/*
 * The web dashboard: the desktop app (desktop/) built to wasm by desktop/scripts/web, served at /
 * on the API's own origin, so the page reaches /api/* with no CORS. Read from disk on every
 * request: rebuilding it (`mise run build-web`) needs no restart of the service.
 */
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { gzip as gzipCb } from 'node:zlib';
import { checkoutDir } from './checkout.js';

const gzip = promisify(gzipCb);

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.wasm': 'application/wasm',
  '.ttf': 'font/ttf',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.json': 'application/json',
};

// HOOKED_WEB_DIR: a build kept outside the checkout (the container image).
function webAppDir() {
  if (process.env.HOOKED_WEB_DIR) return path.resolve(process.env.HOOKED_WEB_DIR);
  return path.join(checkoutDir() || process.cwd(), 'desktop', 'target', 'web');
}

// file → { version, body }. Compressed once per version: the wasm weighs tens of megabytes raw.
const gzipped = new Map();

async function gzipOnce(file, version, raw) {
  const hit = gzipped.get(file);
  if (hit?.version === version) return hit.body;
  const body = await gzip(raw);
  gzipped.set(file, { version, body });
  return body;
}

async function statFile(file) {
  try {
    const info = await fs.stat(file);
    return info.isFile() ? info : null;
  } catch {
    return null;
  }
}

const text = (status, message) => new Response(message, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });

// The file a path names. The app routes nothing itself, so a path without an extension (a
// `/session/<id>` link from a notification or a pull request) loads the page; a missing asset stays
// a 404, or a stale page would get HTML for its wasm.
async function resolveFile(root, pathname) {
  let rel;
  try {
    rel = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  const file = path.join(root, path.normalize(rel));
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  const info = !rel.endsWith('/') && (await statFile(file));
  if (info) return { file, info };
  if (path.extname(rel)) return null;
  const index = path.join(root, 'index.html');
  const indexInfo = await statFile(index);
  return indexInfo ? { file: index, info: indexInfo } : { missingIndex: true };
}

/**
 * → the Response for a GET or HEAD of `pathname` outside /api/, or null for any other method.
 */
async function webAppResponse(request, pathname) {
  if (request.method !== 'GET' && request.method !== 'HEAD') return null;
  const found = await resolveFile(webAppDir(), pathname);
  if (!found) return text(404, 'not found');
  if (found.missingIndex) return text(503, 'The hooked web app is not built: run `mise run build-web`, then reload.');

  const { file, info } = found;
  const version = `${info.size}-${info.mtimeMs}`;
  // Weak: the gzipped and the raw bodies are the same file.
  const etag = `W/"${version}"`;
  const headers = {
    'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
    'Cache-Control': 'no-cache',
    ETag: etag,
    Vary: 'Accept-Encoding',
  };
  const inm = request.headers.get('if-none-match');
  if (inm && inm.split(',').some((t) => t.trim() === etag)) return new Response(null, { status: 304, headers });
  if (request.method === 'HEAD') return new Response(null, { headers });

  let body = await fs.readFile(file);
  if (/\bgzip\b/.test(request.headers.get('accept-encoding') || '') && body.length > 1024) {
    body = await gzipOnce(file, version, body);
    headers['Content-Encoding'] = 'gzip';
  }
  return new Response(body, { headers: { ...headers, 'Content-Length': String(body.length) } });
}

export { webAppResponse };
