/*
 * Loads the agent tools of extensions (their tools.cjs) for the MCP server and for
 * hooked's pi package. hooked passes the files to load, already in order, in
 * HOOKED_EXTENSION_TOOLS (comma-separated absolute paths): the order is part of every session's
 * prompt prefix, so it is decided once, by hooked (server/extensions.js `sessionToolFiles`).
 */
'use strict';

const fs = require('fs');
const path = require('path');

// tools.cjs is a factory `(h) => ({ tools })` (extension contract) or, for a legacy extension, the
// `{ tools }` object itself.
function loadToolDefs(file, helpers) {
  const mod = require(file);
  const def = typeof mod === 'function' ? mod(helpers) : mod;
  return Array.isArray(def && def.tools) ? def.tools : [];
}

function parseToolFiles(list) {
  return String(list || '').split(',').map((s) => s.trim()).filter(Boolean);
}

// A file that fails to load is skipped: one broken extension never takes the server down.
function toolsFromFiles(files, helpers) {
  const out = [];
  for (const file of files) {
    try { out.push(...loadToolDefs(file, helpers)); } catch (e) {
      process.stderr.write(`[hooked] tools of ${file}: ${(e && e.message) || e}\n`);
    }
  }
  return out;
}

// A server started by hand (no HOOKED_EXTENSION_TOOLS): every extension on disk, by id. A bundled
// extension wins over an installed one with the same id.
function toolFilesOnDisk(checkout, installedDir) {
  const byId = new Map();
  for (const root of [path.join(checkout, 'extensions'), installedDir]) {
    let ids = [];
    try { ids = fs.readdirSync(root); } catch (_) { continue; }
    for (const id of ids) {
      const file = path.join(root, id, 'tools.cjs');
      if (!byId.has(id) && !id.startsWith('.') && fs.existsSync(file)) byId.set(id, file);
    }
  }
  return [...byId.keys()].sort().map((id) => byId.get(id));
}

// Where each extension tool goes in a session's list. A tool may name `after`: a tool name, or a list
// of them, the first one present wins. It is then served right after that tool, inside the core's
// list, so a tool that moved out of the core keeps its historical place, and the bytes of the list
// with the extension on stay those of before. A name in `after` that is another extension tool
// waits for that tool to be placed. Tools anchored to the same tool keep their relative order.
// A tool with no `after`, or none of whose anchors is offered, goes after the core list, in the
// order the files came (the engine's historical order).
function mergeTools(core, extension) {
  const out = [...core];
  const anchorOf = new Map();
  const names = (t) => (Array.isArray(t.after) ? t.after : t.after ? [t.after] : []);
  let pending = extension.filter((t) => names(t).length);
  for (let progress = true; pending.length && progress; ) {
    progress = false;
    const waiting = new Set(pending.map((t) => t.name));
    const next = [];
    for (const t of pending) {
      const anchor = names(t).find((n) => out.some((x) => x.name === n) || (waiting.has(n) && n !== t.name));
      if (!anchor) { waiting.delete(t.name); progress = true; continue; }
      if (waiting.has(anchor) && !out.some((x) => x.name === anchor)) { next.push(t); continue; }
      let at = out.findIndex((x) => x.name === anchor) + 1;
      while (at < out.length && anchorOf.get(out[at].name) === anchor) at++;
      out.splice(at, 0, t);
      anchorOf.set(t.name, anchor);
      waiting.delete(t.name);
      progress = true;
    }
    pending = next;
  }
  // The rest (no anchor offered, or a cycle of anchors) after the core list, in file order.
  return [...out, ...extension.filter((t) => !out.includes(t))];
}

module.exports = { loadToolDefs, parseToolFiles, toolsFromFiles, toolFilesOnDisk, mergeTools };
