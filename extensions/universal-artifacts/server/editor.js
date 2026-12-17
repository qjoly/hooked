/**
 * The editor of a universal artifact's words, in two pages:
 * - the shell (api.js `view`), hooked's own page: trusted, it can call hooked's API. It shows the
 *   artifact in a sandboxed frame, saves the edits the frame hands it, and lists the versions of
 *   the artifact in a column beside it (editor/shell.js).
 * - the artifact itself (api.js `content?embed=1`), sandboxed, with editor/frame.js injected: it
 *   makes the words editable and posts each change to the shell.
 *   An HTML page also gets editor/drag.js, which posts where a dragged block was dropped.
 * The artifact's page cannot save on its own: its origin is opaque, so hooked's API refuses it,
 * and giving it hooked's origin would hand hooked's API to the agent's scripts.
 */

import { readFileSync } from 'node:fs';

const FRAME_SCRIPT = readFileSync(new URL('../editor/frame.js', import.meta.url), 'utf8').trim();
const DRAG_SCRIPT = readFileSync(new URL('../editor/drag.js', import.meta.url), 'utf8').trim();
const SHELL_SCRIPT = readFileSync(new URL('../editor/shell.js', import.meta.url), 'utf8').trim();

// Must match the content route's CSP: the frame attribute keeps the artifact sandboxed even on an
// answer that carries no CSP (an error page).
const FRAME_SANDBOX = 'allow-scripts allow-popups allow-forms';

const FONTS = '-apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif';

const SHELL_CSS = `
  html, body { margin: 0; height: 100%; }
  body { display: flex; }
  main { position: relative; flex: 1; min-width: 0; }
  iframe { display: block; width: 100%; height: 100%; border: 0; }
  [hidden] { display: none !important; }
  #bar { position: absolute; right: 12px; bottom: 12px; display: flex; align-items: center; gap: 6px; padding: 4px;
    border-radius: 999px; background: rgba(24, 24, 27, 0.88); color: #fafafa; box-shadow: 0 4px 16px rgba(0, 0, 0, 0.25);
    font: 13px/1.2 ${FONTS}; opacity: 0.6; transition: opacity 0.15s; }
  #bar:hover, #bar:focus-within, #bar.editing { opacity: 1; }
  #bar button { font: inherit; color: inherit; background: rgba(255, 255, 255, 0.12); border: 0; border-radius: 999px;
    padding: 5px 12px; cursor: pointer; }
  #bar select { font: inherit; color: inherit; background: #3f3f46; border: 0; border-radius: 999px; padding: 5px 8px; cursor: pointer; }
  #bar button:hover { background: rgba(255, 255, 255, 0.22); }
  #bar button[aria-pressed="true"], #bar button[aria-expanded="true"] { background: #3b82f6; }
  #status { padding: 0 6px; max-width: 30rem; }
  #status:empty { display: none; }
  #status[data-tone="error"] { color: #fca5a5; }
  #history { color-scheme: light dark; box-sizing: border-box; flex: none; width: 280px; height: 100%; overflow-y: auto;
    background: light-dark(#fafafa, #18181b); color: light-dark(#18181b, #fafafa);
    border-left: 1px solid light-dark(#e4e4e7, #3f3f46); font: 13px/1.45 ${FONTS}; }
  #history header { position: sticky; top: 0; display: flex; align-items: center; justify-content: space-between;
    padding: 10px 8px 10px 14px; background: inherit; border-bottom: 1px solid light-dark(#e4e4e7, #3f3f46); }
  #history h2 { margin: 0; font-size: 13px; font-weight: 600; }
  #history button { font: inherit; color: inherit; background: light-dark(#e4e4e7, #3f3f46); border: 0; border-radius: 6px;
    padding: 4px 10px; cursor: pointer; }
  #history button:hover { background: light-dark(#d4d4d8, #52525b); }
  #history ol { list-style: none; margin: 0; padding: 0; }
  #history li { padding: 10px 14px; border-bottom: 1px solid light-dark(#e4e4e7, #27272a); }
  #history li[aria-current] { background: light-dark(#eff6ff, #1e293b); }
  #history p { margin: 0 0 4px; overflow-wrap: anywhere; }
  #history-note:empty { margin: 0; }
  #history-note:not(:empty) { padding: 10px 14px; }
  #history .meta, #history .note { color: light-dark(#52525b, #a1a1aa); }
  #history .words { display: -webkit-box; -webkit-box-orient: vertical; -webkit-line-clamp: 4; overflow: hidden; }
  #history del { color: light-dark(#b91c1c, #fca5a5); }
  #history ins { color: light-dark(#15803d, #86efac); text-decoration: none; }
  @media (max-width: 600px) {
    #history { position: fixed; inset: 0 0 0 auto; max-width: 85vw; box-shadow: -4px 0 16px rgba(0, 0, 0, 0.25); }
  }`;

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
<main>
<iframe id="artifact" src="${escapeHtml(frameUrl)}" sandbox="${FRAME_SANDBOX}" title="${escapeHtml(slug)}"></iframe>
<div id="bar">
  <span id="status" role="status"></span>
  <select id="block-type" aria-label="Type of the selected block" hidden></select>
  <button id="reload" type="button" hidden>Reload</button>
  <button id="undo" type="button" hidden>Undo</button>
  <button id="show-history" type="button" aria-expanded="false" aria-controls="history">History</button>
  <button id="edit" type="button" aria-pressed="false" hidden>Edit</button>
</div>
</main>
<aside id="history" aria-label="History" hidden>
  <header><h2>History</h2><button id="close-history" type="button">Close</button></header>
  <p id="history-note" class="note" role="status"></p>
  <ol id="versions"></ol>
</aside>
<script nonce="${nonce}">(${SHELL_SCRIPT})(${scriptJson({ slug })});</script>
</body>
</html>`;
}

/**
 * The script that makes an artifact's page editable inside the shell.
 * @param {{ version: number, scope: 'document' | 'body', blockTypes?: string[] }} config  see editor/frame.js
 */
export function editorFrameScript(config) {
  return `<script>(${FRAME_SCRIPT})(${scriptJson(config)});</script>`;
}

/** `html` with the editor's scripts before its last </body>, or at its end without one. */
export function withEditorFrameScript(html, config) {
  const end = html.toLowerCase().lastIndexOf('</body');
  const script = `<script>(${DRAG_SCRIPT})();</script>${editorFrameScript(config)}`;
  return end === -1 ? html + script : html.slice(0, end) + script + html.slice(end);
}
