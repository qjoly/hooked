/*
 * Local read of the universal artifacts store (~/.artifacts by default, $ARTIFACTS_HOME
 * otherwise): index.json maps slug → { name, type, ext, ... } and the raw content sits in
 * <slug><ext> next to it. Read from disk on purpose: the artifacts server guards every HTTP
 * route with X-Artifacts-Token, which a native web view cannot send, so hooked's own content
 * route (api.js) serves the bytes straight from here.
 */
import fs from 'node:fs';
import path from 'node:path';

// Same shape the artifacts server generates: lowercase slug, no path separators.
const SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

export function artifactsHome(ctx) {
  return process.env.ARTIFACTS_HOME || path.join(ctx?.home || process.env.HOME || '', '.artifacts');
}

/**
 * The raw artifact for `slug`, or null when the store does not know it. `slug` is validated and
 * the resolved path must stay inside `home` (no traversal through a crafted slug/ext).
 */
export function readArtifactRaw(home, slug) {
  if (typeof slug !== 'string' || !SLUG_RE.test(slug)) return null;
  const root = path.resolve(home);
  let index;
  try {
    index = JSON.parse(fs.readFileSync(path.join(root, 'index.json'), 'utf8'));
  } catch {
    return null;
  }
  const entry = index?.[slug];
  if (!entry || typeof entry !== 'object') return null;
  const ext = typeof entry.ext === 'string' && entry.ext.startsWith('.') ? entry.ext : `.${entry.type || 'bin'}`;
  const file = path.resolve(root, `${slug}${ext}`);
  if (file !== root && !file.startsWith(root + path.sep)) return null;
  let content;
  try {
    content = fs.readFileSync(file);
  } catch {
    return null;
  }
  return { content, type: entry.type || 'unknown', ext };
}

export function contentTypeFor(type, ext) {
  switch (type) {
    case 'html':
      return 'text/html; charset=utf-8';
    case 'svg':
      return 'image/svg+xml';
    case 'markdown':
      return 'text/markdown; charset=utf-8';
    case 'image': {
      switch ((ext || '').toLowerCase()) {
        case '.png': return 'image/png';
        case '.jpg':
        case '.jpeg': return 'image/jpeg';
        case '.gif': return 'image/gif';
        case '.webp': return 'image/webp';
        case '.svg': return 'image/svg+xml';
        default: return 'application/octet-stream';
      }
    }
    default:
      return 'application/octet-stream';
  }
}
