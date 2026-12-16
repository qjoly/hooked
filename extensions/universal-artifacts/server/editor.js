/**
 * The editor of a universal artifact's words, in two pages:
 * - the shell (api.js `view`), hooked's own page: trusted, it can call hooked's API. It shows the
 *   artifact in a sandboxed frame and saves the edits the frame hands it (editor/shell.js).
 * - the artifact itself (api.js `content?embed=1`), sandboxed, with editor/frame.js injected: it
 *   makes the words editable and posts each change to the shell.
 * The artifact's page cannot save on its own: its origin is opaque, so hooked's API refuses it,
 * and giving it hooked's origin would hand hooked's API to the agent's scripts.
 */

import { readFileSync } from 'node:fs';

const FRAME_SCRIPT = readFileSync(new URL('../editor/frame.js', import.meta.url), 'utf8').trim();
const SHELL_SCRIPT = readFileSync(new URL('../editor/shell.js', import.meta.url), 'utf8').trim();

// Must match the content route's CSP: the frame attribute keeps the artifact sandboxed even on an
// answer that carries no CSP (an error page).
const FRAME_SANDBOX = 'allow-scripts allow-popups allow-forms';

const SHELL_CSS = `
  html, body { margin: 0; height: 100%; }
  iframe { display: block; width: 100%; height: 100%; border: 0; }
  [hidden] { display: none !important; }
  #bar { position: fixed; right: 12px; bottom: 12px; display: flex; align-items: center; gap: 6px; padding: 4px;
    border-radius: 999px; background: rgba(24, 24, 27, 0.88); color: #fafafa; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
    font: 13px/1.2 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; opacity: 0.6; transition: opacity 0.15s; }
  #bar:hover, #bar:focus-within, #bar.editing { opacity: 1; }
  #bar button { font: inherit; color: inherit; background: rgba(255, 255, 255, 0.12); border: 0; border-radius: 999px;
    padding: 5px 12px; cursor: pointer; }
  #bar button:hover { background: rgba(255, 255, 255, 0.22); }
  #bar button[aria-pressed="true"] { background: #3b82f6; }
  #status { padding: 0 6px; max-width: 30rem; }
  #status:empty { display: none; }
  #status[data-tone="error"] { color: #fca5a5; }`;

function escapeHtml(text) {
  return String(text).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

// JSON that cannot end the <script> it sits in.
const scriptJson = (value) => JSON.stringify(value).replace(/</g, '\\u003c');

/** The shell's own CSP: only its nonce'd script and style run, and it frames hooked's pages only. */
export function editorShellCsp(nonce) {
  return `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-src 'self'; `
    + `connect-src 'self'; base-uri 'none'; form-action 'none'`;
}

/** The shell page of `slug` (already checked against the slugs the server generates). */
export function editorShellPage(slug, nonce) {
  const frameUrl = `content?slug=${encodeURIComponent(slug)}&embed=1`;
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(slug)}</title>
<style nonce="${nonce}">${SHELL_CSS}</style>
</head>
<body>
<iframe id="artifact" src="${escapeHtml(frameUrl)}" sandbox="${FRAME_SANDBOX}" title="${escapeHtml(slug)}"></iframe>
<div id="bar" hidden>
  <span id="status" role="status"></span>
  <button id="reload" type="button" hidden>Reload</button>
  <button id="undo" type="button" hidden>Undo</button>
  <button id="edit" type="button" aria-pressed="false">Edit</button>
</div>
<script nonce="${nonce}">(${SHELL_SCRIPT})(${scriptJson({ slug })});</script>
</body>
</html>`;
}

/**
 * The script that makes an artifact's page editable inside the shell.
 * @param {{ version: number, scope: 'document' | 'body' }} config  see editor/frame.js
 */
export function editorFrameScript(config) {
  return `<script>(${FRAME_SCRIPT})(${scriptJson(config)});</script>`;
}

/** `html` with the editor's script before its last </body>, or at its end without one. */
export function withEditorFrameScript(html, config) {
  const end = html.toLowerCase().lastIndexOf('</body');
  const script = editorFrameScript(config);
  return end === -1 ? html + script : html.slice(0, end) + script + html.slice(end);
}
