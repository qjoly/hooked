/*
 * The viewer page (api.js `view`) and the files it loads (`assets/*`).
 *
 * The page is hooked's own origin, so its scripts can call hooked's API as the user, and it
 * renders a file an agent may have written. Hence a CSP that runs only the files below, by nonce
 * (an imported module inherits its importer's nonce), and never eval: PDF.js is told not to try
 * (`isEvalSupported: false`), which is what kept CVE-2024-4367's font trick from running code.
 * Nothing of the PDF reaches the DOM as HTML: text goes in with textContent.
 */
import fs from 'node:fs';
import crypto from 'node:crypto';

const JS = 'text/javascript; charset=utf-8';
// Served path → [file of the extension, content type]. Nothing else is served.
const ASSETS = {
  'viewer.js': ['viewer/viewer.js', JS],
  'viewer.css': ['viewer/viewer.css', 'text/css; charset=utf-8'],
  'pdf.min.mjs': ['vendor/pdfjs/pdf.min.mjs', JS],
  'pdf.worker.min.mjs': ['vendor/pdfjs/pdf.worker.min.mjs', JS],
};
const loaded = new Map(); // served path → { body, etag }: a loaded version of the extension never changes

export function asset(name) {
  if (!Object.hasOwn(ASSETS, name)) return null;
  if (!loaded.has(name)) {
    const [file, type] = ASSETS[name];
    const body = fs.readFileSync(new URL('../' + file, import.meta.url));
    loaded.set(name, { body, type, etag: '"' + crypto.createHash('sha1').update(body).digest('base64url') + '"' });
  }
  return loaded.get(name);
}

export function viewerCsp(nonce) {
  return [
    "default-src 'none'",
    `script-src 'nonce-${nonce}'`,
    `style-src 'nonce-${nonce}'`,
    // PDF.js parses in a module worker; the worker's URL is set by viewer.js.
    "worker-src 'self'",
    "connect-src 'self'",
    'img-src data: blob:',
    'font-src data: blob:',
    "base-uri 'none'",
    "form-action 'none'",
    "frame-ancestors 'self'",
  ].join('; ');
}

const escapeHtml = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

/** The viewer of `pdfPath` in session `sessionId` (both already checked). */
export function viewerPage({ sessionId, pdfPath, name, nonce }) {
  const data = { session: sessionId, path: pdfPath };
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(name)}</title>
<link rel="stylesheet" nonce="${nonce}" href="assets/viewer.css">
<script type="module" nonce="${nonce}" src="assets/viewer.js"></script>
</head>
<body data-session="${escapeHtml(data.session)}" data-path="${escapeHtml(data.path)}">
<header id="bar">
  <span id="name">${escapeHtml(name)}</span>
  <span id="status" role="status"></span>
  <span class="grow"></span>
  <button id="zone" type="button" aria-pressed="false" title="Drag over a page to comment on a zone (Z)">Zone</button>
  <button id="zoom-out" type="button" title="Zoom out (−)">−</button>
  <button id="zoom-in" type="button" title="Zoom in (+)">+</button>
  <button id="send" type="button" disabled>Send</button>
</header>
<div id="body">
  <main id="pages" tabindex="-1"></main>
  <aside id="threads" aria-label="Comments">
    <p id="hint">Select text, or press Zone and drag over a page, to comment. Comments wait here until you Send them to the agent.</p>
    <ol id="list"></ol>
    <details id="archived" hidden><summary>Archived</summary><ol id="archived-list"></ol></details>
  </aside>
</div>
<form id="composer" hidden>
  <p id="composer-anchor"></p>
  <textarea id="composer-text" rows="4" placeholder="Your comment for the agent" required></textarea>
  <div class="actions"><button type="button" id="composer-cancel">Cancel</button><button type="submit">Add comment</button></div>
</form>
<button id="comment-selection" type="button" hidden>Comment</button>
</body>
</html>
`;
}
