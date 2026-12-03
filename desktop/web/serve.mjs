// Serves the web build (target/web, from scripts/web) and forwards /api/* to a running hooked,
// so the page reaches the API on its own origin: no CORS on the service's side.
//   node web/serve.mjs   then open http://localhost:4130
// HOOKED_URL: the service (default http://127.0.0.1:4123). HOOKED_WEB_PORT: this server's port.
// HOST: the address to listen on, local only by default like hooked itself.
import { createServer, request } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';

const root = fileURLToPath(new URL('../target/web/', import.meta.url));
const upstream = new URL(process.env.HOOKED_URL || 'http://127.0.0.1:4123');
const port = Number(process.env.HOOKED_WEB_PORT || 4130);
const host = process.env.HOST || '127.0.0.1';

const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.json': 'application/json',
};

/** Gzipped once per file version: the wasm weighs tens of megabytes raw. */
const gzipped = new Map();

async function serveFile(req, res) {
  const path = normalize(join(root, decodeURIComponent(new URL(req.url, 'http://x').pathname)));
  if (!path.startsWith(root)) return void res.writeHead(403).end();
  const file = path.endsWith('/') ? join(path, 'index.html') : path;
  let info;
  try {
    info = await stat(file);
  } catch {
    return void res.writeHead(404).end('not found');
  }
  const headers = { 'Content-Type': types[extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' };
  let body = await readFile(file);
  if (/\bgzip\b/.test(req.headers['accept-encoding'] || '') && body.length > 1024) {
    const key = `${file}:${info.mtimeMs}`;
    if (!gzipped.has(key)) gzipped.set(key, gzipSync(body));
    body = gzipped.get(key);
    headers['Content-Encoding'] = 'gzip';
  }
  res.writeHead(200, headers).end(body);
}

function forward(req, res) {
  const out = request(
    {
      host: upstream.hostname,
      port: upstream.port,
      method: req.method,
      path: req.url,
      headers: { ...req.headers, host: upstream.host },
    },
    (up) => {
      res.writeHead(up.statusCode, up.headers);
      // Event streams go through as they come.
      res.flushHeaders();
      up.pipe(res);
    },
  );
  out.on('error', (e) => {
    if (!res.headersSent) res.writeHead(502, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: `hooked unreachable at ${upstream.origin}: ${e.message}` }));
  });
  req.pipe(out);
  res.on('close', () => out.destroy());
}

createServer((req, res) => {
  if (req.url.startsWith('/api/')) forward(req, res);
  else serveFile(req, res).catch((e) => res.writeHead(500).end(String(e)));
}).listen(port, host, () => {
  console.log(`hooked web (Rune) on http://${host === '0.0.0.0' ? 'localhost' : host}:${port}, API from ${upstream.origin}`);
});
