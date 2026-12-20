import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const port = Number(process.env.PORT ?? 3000);
const host = '0.0.0.0';

const pkg = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8'));

const HTML = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Jargon — Self-Describing Binary Format</title>
  <meta name="description" content="Dependency-free, self-describing binary format for JavaScript objects and collections.">
  <meta property="og:title" content="Jargon — Self-Describing Binary Format">
  <meta property="og:description" content="Dependency-free, self-describing binary format for JavaScript objects and collections.">
  <style>
    :root {
      color-scheme: light;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      --bg: #f8fafc;
      --surface: #ffffff;
      --border: #e2e8f0;
      --text: #0f172a;
      --muted: #475569;
      --accent: #0284c7;
      --accent-hover: #0369a1;
      --mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      background: var(--bg);
      color: var(--text);
      line-height: 1.5;
    }
    main {
      max-width: 820px;
      margin: 0 auto;
      padding: 40px 20px 64px;
    }
    header {
      text-align: center;
      margin-bottom: 32px;
    }
    header img {
      max-width: 280px;
      width: 100%;
      height: auto;
      margin-bottom: 12px;
    }
    header p {
      margin: 0 auto;
      max-width: 560px;
      color: var(--muted);
      font-size: 16px;
    }
    .meta {
      margin-top: 10px;
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
    }
    section {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 20px;
      margin-bottom: 18px;
    }
    h2 {
      margin: 0 0 12px;
      font-size: 16px;
      font-weight: 600;
    }
    label {
      display: block;
      font-size: 13px;
      color: var(--muted);
      margin-bottom: 6px;
    }
    textarea, pre {
      width: 100%;
      font-family: var(--mono);
      font-size: 13px;
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 12px;
      background: #f8fafc;
      color: var(--text);
      margin: 0;
    }
    textarea {
      min-height: 130px;
      resize: vertical;
    }
    pre {
      overflow-x: auto;
      white-space: pre-wrap;
      word-break: break-word;
    }
    .actions {
      display: flex;
      flex-wrap: wrap;
      gap: 10px;
      align-items: center;
      margin: 12px 0;
    }
    button {
      background: var(--accent);
      color: #ffffff;
      border: none;
      border-radius: 6px;
      padding: 8px 14px;
      font-size: 13px;
      font-weight: 600;
      cursor: pointer;
    }
    button:hover { background: var(--accent-hover); }
    button.secondary {
      background: #e2e8f0;
      color: var(--text);
    }
    button.secondary:hover { background: #cbd5e1; }
    .stats {
      font-family: var(--mono);
      font-size: 12px;
      color: var(--muted);
    }
    .grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
      gap: 12px;
      margin-top: 12px;
    }
    .error {
      color: #b91c1c;
      font-family: var(--mono);
      font-size: 13px;
      margin-top: 8px;
    }
    table {
      width: 100%;
      border-collapse: collapse;
      font-size: 13px;
    }
    th, td {
      text-align: left;
      padding: 8px 6px;
      border-bottom: 1px solid var(--border);
    }
    th {
      color: var(--muted);
      font-weight: 600;
    }
    code {
      font-family: var(--mono);
      font-size: 12.5px;
      background: #f1f5f9;
      padding: 1px 5px;
      border-radius: 4px;
    }
  </style>
</head>
<body>
  <main>
    <header>
      <img src="/LOGO.png" alt="Jargon. Self-Describing Binary Format">
      <p>Dependency-free, self-describing binary format for JavaScript objects and collections.</p>
      <div class="meta">${pkg.name} v${pkg.version} &middot; ESM bundle served directly from dist/jargon/index.js</div>
    </header>

    <section>
      <h2>Interactive Encode / Decode Check</h2>
      <label for="input">JSON object or array of objects</label>
      <textarea id="input">{
  "id": 42,
  "name": "Alice",
  "active": true,
  "score": 98.5,
  "tags": ["typescript", "binary"],
  "note": null
}</textarea>
      <div class="actions">
        <button id="run" type="button">Encode &amp; Decode</button>
        <button id="sample-many" type="button" class="secondary">Load Collection Sample</button>
        <span id="stats" class="stats"></span>
      </div>
      <div id="error" class="error" hidden></div>
      <div class="grid">
        <div>
          <label for="hex">Encoded bytes (hex)</label>
          <pre id="hex"></pre>
        </div>
        <div>
          <label for="decoded">Decoded value</label>
          <pre id="decoded"></pre>
        </div>
      </div>
    </section>

    <section>
      <h2>Public API</h2>
      <table>
        <thead>
          <tr><th>Export</th><th>Description</th></tr>
        </thead>
        <tbody>
          <tr><td><code>encode(value, options?)</code></td><td>Encode a single object to <code>Uint8Array</code></td></tr>
          <tr><td><code>decode&lt;T&gt;(input, options?)</code></td><td>Decode a single object from <code>Uint8Array</code> or <code>ArrayBuffer</code></td></tr>
          <tr><td><code>encodeMany(values, options?)</code></td><td>Encode a collection to <code>ArrayBuffer</code></td></tr>
          <tr><td><code>decodeMany&lt;T&gt;(input, options?)</code></td><td>Decode a collection to <code>T[]</code></td></tr>
          <tr><td><code>encodeTo / encodeManyTo</code></td><td>Encode directly into a caller-owned <code>Writer</code></td></tr>
        </tbody>
      </table>
    </section>
  </main>

  <script type="module">
    import { encode, decode, encodeMany, decodeMany } from '/dist/jargon/index.js';

    const inputEl = document.getElementById('input');
    const hexEl = document.getElementById('hex');
    const decodedEl = document.getElementById('decoded');
    const statsEl = document.getElementById('stats');
    const errorEl = document.getElementById('error');

    function toHex(bytes) {
      return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join(' ');
    }

    function runRoundtrip() {
      errorEl.hidden = true;
      errorEl.textContent = '';
      try {
        const parsed = JSON.parse(inputEl.value);
        if (parsed === null || typeof parsed !== 'object') {
          throw new Error('Root value must be an object or an array of objects.');
        }
        const jsonBytes = new TextEncoder().encode(JSON.stringify(parsed)).byteLength;
        let encodedBytes;
        let restored;
        let mode;
        if (Array.isArray(parsed)) {
          const buf = encodeMany(parsed);
          encodedBytes = new Uint8Array(buf);
          restored = decodeMany(buf);
          mode = 'encodeMany / decodeMany';
        } else {
          encodedBytes = encode(parsed);
          restored = decode(encodedBytes);
          mode = 'encode / decode';
        }
        hexEl.textContent = toHex(encodedBytes);
        decodedEl.textContent = JSON.stringify(restored, null, 2);
        statsEl.textContent = mode + ' · Jargon: ' + encodedBytes.byteLength + ' B · JSON: ' + jsonBytes + ' B';
      } catch (err) {
        hexEl.textContent = '';
        decodedEl.textContent = '';
        statsEl.textContent = '';
        errorEl.textContent = err instanceof Error ? err.message : String(err);
        errorEl.hidden = false;
      }
    }

    document.getElementById('run').addEventListener('click', runRoundtrip);
    document.getElementById('sample-many').addEventListener('click', () => {
      inputEl.value = JSON.stringify([
        { id: 42, name: 'Alice', active: true },
        { id: 7, name: 'Bob', active: false },
      ], null, 2);
      runRoundtrip();
    });

    runRoundtrip();
  </script>
</body>
</html>
`;

const STATIC_FILES = new Map([
  ['/LOGO.png', { file: path.join(root, 'LOGO.png'), type: 'image/png' }],
  ['/dist/jargon/index.js', { file: path.join(root, 'dist', 'jargon', 'index.js'), type: 'text/javascript; charset=utf-8' }],
]);

const server = http.createServer(async (req, res) => {
  try {
    const method = req.method ?? 'GET';
    if (method !== 'GET' && method !== 'HEAD') {
      res.writeHead(405, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }

    const url = new URL(req.url ?? '/', `http://${host}:${port}`);
    if (url.pathname === '/health') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : JSON.stringify({ ok: true, name: pkg.name, version: pkg.version }));
      return;
    }

    if (url.pathname === '/') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(method === 'HEAD' ? undefined : HTML);
      return;
    }

    const asset = STATIC_FILES.get(url.pathname);
    if (asset) {
      const data = await fs.readFile(asset.file);
      res.writeHead(200, { 'content-type': asset.type });
      res.end(method === 'HEAD' ? undefined : data);
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
    res.end(method === 'HEAD' ? undefined : JSON.stringify({ error: 'Not found' }));
  } catch (err) {
    res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: err instanceof Error ? err.message : 'Internal server error' }));
  }
});

server.listen(port, host, () => {
  console.log(`Jargon server listening on http://${host}:${port}`);
});
