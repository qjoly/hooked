/*
 * Files attached from the composer (any type). The browser may run on another machine than hooked
 * (pod, remote host), so the bytes are uploaded and the agent gets the server-side path.
 * Layout: UPLOADS_DIR/<unique id>/<sanitized original name>, so the agent sees a readable name.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HOOKED_DIR } from './config.js';

const UPLOADS_DIR = path.join(HOOKED_DIR, 'uploads');
const UPLOAD_MAX_BYTES = 50 * 1024 * 1024;
const MAX_NAME_BYTES = 150;

const TEXT = 'text/plain; charset=utf-8';
const CONTENT_TYPE = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp',
  '.pdf': 'application/pdf', '.json': 'application/json; charset=utf-8', '.csv': 'text/csv; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8', '.mp4': 'video/mp4', '.webm': 'video/webm', '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav', '.zip': 'application/zip', '.gz': 'application/gzip', '.tar': 'application/x-tar',
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.xhtml': 'application/xhtml+xml',
  '.svg': 'image/svg+xml', '.xml': 'application/xml',
};
// Source and plain-text files are shown as text: with nosniff, a browser never runs them.
for (const e of ['txt', 'log', 'js', 'mjs', 'cjs', 'ts', 'tsx', 'jsx', 'py', 'rb', 'go', 'rs', 'java', 'kt', 'c', 'h',
  'cpp', 'hpp', 'cs', 'swift', 'sh', 'zsh', 'bash', 'yaml', 'yml', 'toml', 'ini', 'conf', 'sql', 'diff', 'patch',
  'css', 'svelte', 'vue', 'env', 'tf']) CONTENT_TYPE['.' + e] = TEXT;
// Same-origin HTML/SVG/XML could run script against hooked: always a download.
const FORCE_ATTACHMENT = new Set(['.html', '.htm', '.xhtml', '.svg', '.xml']);
const INLINE_TYPE = /^(image\/(png|jpeg|gif|webp)|application\/pdf|application\/json|text\/(plain|csv|markdown)|video\/|audio\/)/;

function httpError(code, msg) { const e = new Error(msg); e.code = code; return e; }

// Keeps the original name readable while making it a single safe path component.
function sanitizeUploadName(raw) {
  let s = String(raw == null ? '' : raw).normalize('NFC');
  s = s.split(/[\\/]/).pop();
  s = s.replace(/[\u0000-\u001f\u007f-\u009f‎‏‪-‮⁦-⁩]/g, '');
  s = s.replace(/\s+/g, ' ').trim().replace(/^[.\s]+/, '');
  if (Buffer.byteLength(s) > MAX_NAME_BYTES) {
    const ext = path.extname(s);
    const keepExt = ext.length > 1 && Buffer.byteLength(ext) <= 16 ? ext : '';
    let stem = [...s.slice(0, s.length - keepExt.length)];
    while (stem.length && Buffer.byteLength(stem.join('') + keepExt) > MAX_NAME_BYTES) stem.pop();
    s = stem.join('').trimEnd() + keepExt;
  }
  return s || 'file';
}

// Writes `buffer` under a fresh directory. Returns { path, name, size }; throws with `code` 400/413.
function saveUpload(buffer, rawName, dir = UPLOADS_DIR) {
  if (!buffer || !buffer.length) throw httpError(400, 'empty file');
  if (buffer.length > UPLOAD_MAX_BYTES) throw httpError(413, `file too large (> ${UPLOAD_MAX_BYTES / 1024 / 1024} MB)`);
  const name = sanitizeUploadName(rawName);
  fs.mkdirSync(dir, { recursive: true });
  let sub;
  for (let i = 0; ; i++) {
    sub = path.join(dir, Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex'));
    try { fs.mkdirSync(sub); break; } catch (e) { if (e.code !== 'EEXIST' || i > 5) throw e; }
  }
  const fp = path.join(sub, name);
  fs.writeFileSync(fp, buffer, { flag: 'wx' });
  return { path: fp, name, size: buffer.length };
}

function uploadContentType(name) {
  const ext = path.extname(name).toLowerCase();
  const contentType = CONTENT_TYPE[ext] || 'application/octet-stream';
  return { contentType, inline: !FORCE_ATTACHMENT.has(ext) && INLINE_TYPE.test(contentType) };
}

// Reads an upload for the web UI, only inside `dir` (realpath: no traversal, no escaping symlink).
// Returns { buffer, contentType, inline, name } or null.
function readUpload(absPath, dir = UPLOADS_DIR) {
  if (typeof absPath !== 'string' || !absPath) return null;
  let baseReal, real;
  try {
    baseReal = fs.realpathSync(dir);
    real = fs.realpathSync(absPath);
  } catch (_) { return null; }
  if (!real.startsWith(baseReal + path.sep)) return null;
  let st;
  try { st = fs.statSync(real); } catch (_) { return null; }
  if (!st.isFile() || st.size > UPLOAD_MAX_BYTES) return null;
  let buffer;
  try { buffer = fs.readFileSync(real); } catch (_) { return null; }
  const name = path.basename(real);
  return { buffer, name, ...uploadContentType(name) };
}

export { saveUpload, readUpload, sanitizeUploadName, uploadContentType, UPLOADS_DIR, UPLOAD_MAX_BYTES };
