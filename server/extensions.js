/*
 * The extension registry (docs/extensions.md): finds, validates and loads extensions at runtime,
 * so installing, updating or removing one needs neither a rebuild nor a restart of hooked, and
 * cuts no driven session.
 *
 * Two roots: <checkout>/extensions (bundled) and $HOOKED_EXTENSIONS_DIR (installed, default
 * ~/.claude/hooked/extensions). A bundled extension wins over an installed one with the same id.
 *
 * Loading goes through a copy of the folder named after its hash (extension-cache/<id>/<hash>/src):
 * Node never unloads an ES module, and `import(entry + '?v=' + hash)` would only refresh the entry
 * file while its relative imports kept their first version. A new path per version refreshes the
 * whole graph. The old graph stays in V8's module cache: a small, accepted leak per update.
 *
 * Every hook an extension exposes (start, stop, applySettings, available, listeners, handlers) is
 * wrapped: an exception lands in the extension's `errors` and the log, never in the core.
 *
 * Every extension, bundled or installed, follows the same contract: nothing of one is compiled
 * into hooked's build.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { HOOKED_DIR } from './config.js';
import { CAPABILITY_KEYS } from './providerConfig.js';
import { readSettings, registerExtensionSettings, unregisterExtensionSettings, onSettingsWritten, ownSettings, writeOwnSettings } from './settings.js';
import { settingsSchemaError, formEntries, checkSetting } from './settingsSchema.js';
import { checkoutDir } from './checkout.js';
import { onSessionArchived } from './sessionMeta.js';
import { EXTENSION_API, buildContext } from './ext/context.js';
import { subscribeExtension, unsubscribeExtension, emitExtensionEvent } from './extensionEvents.js';
import { registerAgentExtension, unregisterAgentExtension } from './agentExtensions.js';
import { SHARED_RUNTIME, compileExtensionPage, extensionPageFile } from './extensionPages.js';
import { EXTENSION_ID, extensionOn } from '../src/lib/extensions.js';
import { NAV_KEYS } from '../src/lib/nav.js';

// Left to the runtime: the bundler must not try to resolve an extension at build time.
const nativeImport = (url) => import(/* @vite-ignore */ url);

const CACHE_DIR = path.join(HOOKED_DIR, 'extension-cache');
const RESERVED_PAGES = new Set([...NAV_KEYS, 'deck', 'settings', 'session', 'sessions', 'api', '_ext', 'board', 'render', 'new']);
const MENU_WHEN = ['any', 'driven', 'live'];
// The session lenses of the core: an extension lens takes neither their key nor their key binding.
const CORE_LENSES = { chat: '1', review: '3', mcp: '4' };
// The key of an extension's entry among the core's agent extensions (server/agentExtensions.js).
const AGENT_PREFIX = 'extension:';
const SKIPPED_ENTRIES = new Set(['test', 'node_modules', '.origin.json']);

// Pinned on globalThis: Vite re-executes this file after a change in `npm run live`, and the
// running extensions (their timers, their routes) must still be known.
const REG = (globalThis[Symbol.for('hooked.extensions')] ??= {
  booted: false,
  service: false,
  loaded: new Map(),   // id → entry
  rejected: new Map(), // dir → { id, dir, source, error }
  watchers: [],
  notify: null,
  queue: Promise.resolve(),
});
REG.loads ??= new Map(); // id@hash → times loaded in this process

function bundledRoot() {
  if (process.env.HOOKED_BUNDLED_EXTENSIONS_DIR) return process.env.HOOKED_BUNDLED_EXTENSIONS_DIR;
  const root = checkoutDir();
  return root ? path.join(root, 'extensions') : null;
}

function installedRoot() {
  return process.env.HOOKED_EXTENSIONS_DIR || path.join(HOOKED_DIR, 'extensions');
}

function roots() {
  return [{ dir: bundledRoot(), source: 'bundled' }, { dir: installedRoot(), source: 'installed' }].filter((r) => r.dir);
}

// Folders the launcher is moving in or out (`<id>.next`, `<id>.prev`) and hidden ones are not extensions.
function candidateFolders(root) {
  let names = [];
  try { names = fs.readdirSync(root.dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch (_) { return []; }
  return names
    .filter((n) => !n.startsWith('.') && !n.endsWith('.next') && !n.endsWith('.prev'))
    .filter((n) => fs.existsSync(path.join(root.dir, n, 'extension.json')))
    .map((n) => ({ id: n, dir: path.join(root.dir, n), source: root.source }));
}

function walkFiles(dir, rel = '') {
  const out = [];
  for (const d of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
    if (d.name.startsWith('.') || (!rel && SKIPPED_ENTRIES.has(d.name))) continue;
    const r = rel ? rel + '/' + d.name : d.name;
    if (d.isDirectory()) out.push(...walkFiles(dir, r));
    else if (d.isFile()) out.push(r);
  }
  return out.sort();
}

function folderHash(dir) {
  const h = crypto.createHash('sha256');
  for (const rel of walkFiles(dir)) h.update(rel + '\0').update(fs.readFileSync(path.join(dir, rel))).update('\0');
  return h.digest('hex').slice(0, 16);
}

// ── Validation ────────────────────────────────────────────────────────────────────────────────

function manifestError(m, folder) {
  if (!m || typeof m !== 'object') return 'extension.json is not an object';
  if (m.id !== folder) return `id "${m.id}" differs from its folder "${folder}"`;
  if (!EXTENSION_ID.test(m.id)) return `invalid id "${m.id}"`;
  if (typeof m.label !== 'string' || !m.label) return 'label missing';
  if (m.api !== EXTENSION_API) return `api ${m.api}, hooked offers ${EXTENSION_API}`;
  if (m.legacy) return 'legacy extensions are no longer supported: follow the contract (docs/extensions.md)';
  if (m.claudeAccount != null && typeof m.claudeAccount !== 'boolean') return 'claudeAccount must be true or false';
  if (m.requiresCapability != null && !CAPABILITY_KEYS.includes(m.requiresCapability)) return 'requiresCapability must name a provider capability';
  if (m.toolsWhen != null && !(typeof m.toolsWhen === 'string' && /^[A-Za-z]\w*(\.\w+)*$/.test(m.toolsWhen))) return 'toolsWhen must name a setting (a.b.c)';
  if (m.page != null) {
    if (typeof m.page.key !== 'string' || !EXTENSION_ID.test(m.page.key)) return 'page.key missing or invalid';
    if (RESERVED_PAGES.has(m.page.key)) return `page.key "${m.page.key}" is a core page`;
    if (m.page.defaultNav != null && typeof m.page.defaultNav !== 'boolean') return 'page.defaultNav must be true or false';
  }
  const c = m.contributes || {};
  if (c.settings != null) return 'contributes.settings is gone: declare the settings in settings.json (docs/extensions.md)';
  if (c.settingsSection != null) {
    const sec = c.settingsSection;
    if (!sec || typeof sec.title !== 'string' || !sec.title) return 'settingsSection needs a title';
    if (sec.order != null && typeof sec.order !== 'number') return 'settingsSection.order must be a number';
    if (sec.claudeAccount != null && typeof sec.claudeAccount !== 'boolean') return 'settingsSection.claudeAccount must be true or false';
    if (sec.requiresCapability != null && !CAPABILITY_KEYS.includes(sec.requiresCapability)) return 'settingsSection.requiresCapability must name a provider capability';
  }
  if (c.window != null && (typeof c.window !== 'object' || Array.isArray(c.window))) return 'window must be an object';
  if (c.lens != null) {
    const l = c.lens;
    if (!l || !EXTENSION_ID.test(String(l.key || '')) || typeof l.label !== 'string') return 'lens needs a key and a label';
    if (l.key in CORE_LENSES) return `lens.key "${l.key}" is a core lens`;
    if (l.kbd != null && !(/^[2-9]$/.test(l.kbd) && !Object.values(CORE_LENSES).includes(l.kbd))) return `lens.kbd "${l.kbd}" is taken or not a digit`;
  }
  for (const chip of c.toolChip || []) {
    if (!chip || typeof chip.match !== 'string' || typeof chip.label !== 'string') return 'a toolChip entry needs match and label';
    try { new RegExp(chip.match); } catch (_) { return `toolChip ${chip.label}: match is not a regular expression`; }
    if (!c.window) return 'toolChip opens the window: contributes.window is missing';
  }
  for (const b of c.codeBlock || []) {
    if (!b || typeof b.lang !== 'string' || typeof b.label !== 'string') return 'a codeBlock entry needs lang and label';
    try { new RegExp(b.lang); if (b.needsMeta != null) new RegExp(b.needsMeta); } catch (_) { return `codeBlock ${b.label}: not a regular expression`; }
    if (!c.window) return 'codeBlock opens the window: contributes.window is missing';
  }
  for (const f of c.reviewFilter || []) {
    if (!f || !EXTENSION_ID.test(String(f.id || '')) || typeof f.label !== 'string') return 'a reviewFilter entry needs an id and a label';
    const patterns = [].concat(f.match);
    if (!patterns.length || !patterns.every((p) => typeof p === 'string')) return `reviewFilter ${f.id}: match must be a regular expression or a list of them`;
    try { patterns.forEach((p) => new RegExp(p)); } catch (_) { return `reviewFilter ${f.id}: not a regular expression`; }
  }
  if (c.tags != null && !(Array.isArray(c.tags) && c.tags.every((t) => typeof t === 'string' && /^[a-z0-9][a-z0-9-]{0,23}$/.test(t)))) return 'tags must be a list of tag names';
  for (const a of c.sessionMenu || []) {
    if (!a || typeof a.id !== 'string' || typeof a.label !== 'string' || typeof a.post !== 'string') return 'a sessionMenu entry needs id, label and post';
    if (a.when != null && !MENU_WHEN.includes(a.when)) return `sessionMenu ${a.id}: when must be one of ${MENU_WHEN.join(', ')}`;
  }
  return null;
}

// The modules a source file names: `from '…'`, `import '…'`, `import('…')`, `require('…')`, read in
// code only. Strings and comments are skipped, so a tool description quoting `require("x")` (the
// Luau example of show_panel) is not taken for an import.
const SPEC_AT = /^(?:from|import|require)\s*\(?\s*(['"])/;
// After these words a `/` opens a regex, not a division (`return /'/.test(x)`).
const REGEX_AFTER_WORD = /(?:^|[^\w$.])(?:return|typeof|case|in|of|void|await|yield|delete|throw|new|else|do|instanceof)$/;
function importSpecs(src) {
  const out = [];
  for (let i = 0; i < src.length; ) {
    const c = src[i];
    if (c === '/' && src[i + 1] === '/') { i = src.indexOf('\n', i); if (i < 0) break; continue; }
    if (c === '/' && src[i + 1] === '*') { i = src.indexOf('*/', i + 2); if (i < 0) break; i += 2; continue; }
    const before = c === '/' ? src.slice(0, i).trimEnd() : '';
    if (c === '/' && (/[(,=:[!&|?{};+\-*%<>~^]$|^$/.test(before.slice(-1)) || REGEX_AFTER_WORD.test(before))) {
      // A regex literal (a quote in it must not open a string).
      for (i++; i < src.length && src[i] !== '/' && src[i] !== '\n'; i++) {
        if (src[i] === '\\') i++;
        else if (src[i] === '[') while (++i < src.length && src[i] !== ']') if (src[i] === '\\') i++;
      }
      i++;
      continue;
    }
    if (c === '"' || c === "'" || c === '`') {
      for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++;
      i++;
      continue;
    }
    const m = /[\w$.]/.test(src[i - 1] || '') ? null : SPEC_AT.exec(src.slice(i, i + 40));
    if (m) {
      const start = i + m[0].length;
      const end = src.indexOf(m[1], start);
      if (end < 0) break;
      out.push(src.slice(start, end));
      i = end + 1;
      continue;
    }
    i++;
  }
  return out;
}

// Server code may only name node:* built-ins, the page only the shared runtime; nothing may leave
// the folder. The page compiler enforces the page rule again on what it actually bundles.
function importError(dir) {
  for (const rel of walkFiles(dir)) {
    if (!/\.(m?js|cjs|svelte)$/.test(rel)) continue;
    const isPage = rel.startsWith('ui/');
    let src = fs.readFileSync(path.join(dir, rel), 'utf8');
    // In a component, only its scripts import; the markup is text.
    if (rel.endsWith('.svelte')) src = [...src.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
    for (const spec of importSpecs(src)) {
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(path.join(dir, rel)), spec);
        if (!target.startsWith(dir + path.sep)) return `${rel}: import leaves the extension folder (${spec})`;
      } else if (isPage ? !SHARED_RUNTIME.includes(spec) : !spec.startsWith('node:')) {
        return `${rel}: import not allowed (${spec})`;
      }
    }
  }
  return null;
}

function readManifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, 'extension.json'), 'utf8'));
}

// settings.json: the keys the extension adds to hooked's settings ({} without the file).
function readSettingsSpec(dir) {
  const file = path.join(dir, 'settings.json');
  if (!fs.existsSync(file)) return { spec: {} };
  let spec;
  try { spec = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { return { error: 'settings.json: ' + (e.message || e) }; }
  const error = settingsSchemaError(spec);
  return error ? { error } : { spec };
}

function scanFolder({ id, dir, source }) {
  let manifest;
  try { manifest = readManifest(dir); } catch (e) {
    return { id, dir, source, error: 'extension.json: ' + (e.message || e) };
  }
  const { spec, error: specError } = readSettingsSpec(dir);
  const error = manifestError(manifest, id) || specError || importError(dir);
  return error ? { id, dir, source, manifest, error } : { id, dir, source, manifest, settingsSpec: spec, hash: folderHash(dir) };
}

// The folder that provides `id` now (bundled first), plus the installed duplicate it shadows.
function locate(id) {
  const found = roots().map((r) => ({ id, dir: path.join(r.dir, id), source: r.source }))
    .filter((f) => fs.existsSync(path.join(f.dir, 'extension.json')));
  return { winner: found[0] || null, shadowed: found.slice(1) };
}

// ── Settings ──────────────────────────────────────────────────────────────────────────────────

// Hands the settings.json keys to the core's settings (server/settings.js): owned while the
// extension is on. → null, or why they cannot be (a key of hooked's or of another extension).
function registerSettings(scan) {
  const page = scan.manifest.page;
  return registerExtensionSettings(scan.id, {
    on: scan.manifest.default,
    spec: scan.settingsSpec || {},
    nav: page?.defaultNav ? { key: page.key, order: page.order ?? 1000 } : null,
  });
}

// applySettings(values) of a running extension whose own keys a write changed, whoever wrote them
// (POST /api/settings, its form, the desktop or Android apps). Once per process, at the first load.
function listenToSettings() {
  REG.settingsListener ??= onSettingsWritten((before, after) => {
    for (const entry of REG.loaded.values()) {
      if (!entry.running || typeof entry.lifecycle.applySettings !== 'function' || !Object.keys(entry.settingsSpec || {}).length) continue;
      const values = ownSettings(entry.id, after);
      if (JSON.stringify(ownSettings(entry.id, before)) !== JSON.stringify(values)) guard(entry, 'applySettings', () => entry.lifecycle.applySettings(values));
    }
  });
}

// ── Load, start, stop ─────────────────────────────────────────────────────────────────────────

// A version loaded again in the same process (uninstalled then reinstalled) gets a fresh copy: the
// same path would hand back the cached module graph, with the state its first instance left.
function snapshot(scan) {
  const key = scan.id + '@' + scan.hash;
  const n = REG.loads.get(key) || 0;
  REG.loads.set(key, n + 1);
  const dest = path.join(CACHE_DIR, scan.id, scan.hash, n ? `src.${n}` : 'src');
  if (!fs.existsSync(path.join(dest, 'extension.json'))) {
    const tmp = dest + '.tmp-' + process.pid;
    fs.rmSync(tmp, { recursive: true, force: true });
    for (const rel of walkFiles(scan.dir)) {
      fs.mkdirSync(path.dirname(path.join(tmp, rel)), { recursive: true });
      fs.copyFileSync(path.join(scan.dir, rel), path.join(tmp, rel));
    }
    fs.rmSync(dest, { recursive: true, force: true });
    fs.renameSync(tmp, dest);
  }
  return dest;
}

// The MCP server's loader, so every engine reads a tools.cjs the same way. Required from the
// checkout at call time: the server bundle does not live next to mcp/.
const loadToolDefs = (file, helpers) => createRequire(path.join(checkoutDir(), 'package.json'))('./mcp/extensionTools.cjs').loadToolDefs(file, helpers);
const STUB_HELPERS = { httpRequest: async () => ({ ok: false }), resultFrom: (r) => r };
const coreToolNames = () => createRequire(path.join(checkoutDir(), 'package.json'))('./mcp/server.cjs').coreToolNames();

// An extension's tool names as its tools.cjs declares them now. A factory may declare different
// tools as the settings change (the hub and node extensions declare theirs only while their switch
// is on): the names read when the extension loaded can be stale by the time another one reloads.
function currentToolNames(entry) {
  if (!entry.srcDir || !fs.existsSync(path.join(entry.srcDir, 'tools.cjs'))) return entry.tools;
  try { entry.tools = loadToolDefs(path.join(entry.srcDir, 'tools.cjs'), STUB_HELPERS).map((t) => t.name); } catch (_) { /* keep the last names */ }
  return entry.tools;
}

// An extension tool named like a core tool or another extension's would shadow it in every session.
function toolClash(entry) {
  const core = coreToolNames();
  const others = [...REG.loaded.values()].filter((e) => e.id !== entry.id).map((e) => ({ id: e.id, tools: currentToolNames(e) }));
  for (const name of entry.tools) {
    if (core.has(name)) return `tool "${name}" is already provided by hooked`;
    const other = others.find((e) => e.tools.includes(name));
    if (other) return `tool "${name}" is already provided by ${other.id}`;
  }
  return null;
}

// Two extensions on one page key would render two tabs and one route for both.
function pageClash(scan) {
  const key = scan.manifest.page?.key;
  const other = key && [...REG.loaded.values()].find((e) => e.id !== scan.id && e.manifest.page?.key === key);
  return other ? `page.key "${key}" is already used by ${other.id}` : null;
}

async function loadExtension(scan) {
  const srcDir = snapshot(scan);
  const has = (rel) => fs.existsSync(path.join(srcDir, rel));
  const importFrom = async (rel) => (has(rel) ? (await nativeImport(pathToFileURL(path.join(srcDir, rel)).href)).default : null);
  const entry = {
    ...scan,
    srcDir,
    lifecycle: (await importFrom('server/index.js')) || {},
    routes: {},
    running: false,
    errors: [],
    tools: has('tools.cjs') ? loadToolDefs(path.join(srcDir, 'tools.cjs'), STUB_HELPERS).map((t) => t.name) : [],
    page: null,
  };
  entry.ctx = buildContext({
    id: scan.id, service: REG.service, reservedTags,
    extensionActive: (other) => { const e = REG.loaded.get(other); return !!e && isActive(e, readSettings()); },
  });
  const apiFactory = await importFrom('api.js');
  if (apiFactory) entry.routes = apiFactory(entry.ctx) || {};
  const section = !!scan.manifest.contributes?.settingsSection;
  const window = !!scan.manifest.contributes?.window;
  const lens = !!scan.manifest.contributes?.lens;
  if (section && !has('ui/Settings.svelte')) throw new Error('settingsSection needs ui/Settings.svelte');
  if (lens && !has('ui/Lens.svelte')) throw new Error('lens needs ui/Lens.svelte');
  if (window && !has('ui/Window.svelte')) throw new Error('window needs ui/Window.svelte');
  // A UI that does not compile costs the UI only: tools, routes and loops stay on, and the error
  // is shown where the page would be.
  if (scan.manifest.page || section || window || lens) {
    try {
      entry.page = await compileExtensionPage({ id: scan.id, hash: scan.hash, srcDir, page: !!scan.manifest.page, settings: section, window, lens });
    } catch (e) {
      entry.uiError = String(e?.message || e).slice(0, 2000);
      console.error(`[hooked] extension ${scan.id}: UI not compiled: ${entry.uiError}`);
    }
  }
  return entry;
}

function guard(entry, what, fn) {
  try { return fn(); } catch (e) {
    const msg = `${what}: ${e?.message || e}`;
    if (!entry.errors.includes(msg)) entry.errors.push(msg);
    console.error(`[hooked] extension ${entry.id}: ${msg}`);
    return undefined;
  }
}

function enabled(entry, settings = readSettings()) {
  return extensionOn(settings, entry.id, entry.manifest.default);
}

function available(entry) {
  // Not guarded: it is asked on every listing, and a throw only means "not here".
  const fn = entry.lifecycle.available;
  try { return fn ? !!fn() : true; } catch (_) { return false; }
}

function activate(entry) {
  if (entry.running) return;
  entry.errors = [];
  entry.running = true;
  guard(entry, 'start', () => entry.lifecycle.start?.(entry.ctx));
  subscribeExtension(entry.id, entry.lifecycle.on);
  // SDK plugins of driven Claude sessions, decided at each launch like the tools.
  if (typeof entry.lifecycle.plugins === 'function') {
    registerAgentExtension(AGENT_PREFIX + entry.id, { plugins: () => guard(entry, 'plugins', () => entry.lifecycle.plugins(entry.ctx)) || [] });
  }
  // Started after the boot's resume of driven sessions: its afterResume runs now.
  if (REG.resumed) guard(entry, 'afterResume', () => entry.lifecycle.afterResume?.(entry.ctx));
}

// The boot resumed the driven sessions (or had none to resume): every running extension's
// `afterResume(ctx)` runs once, now; one started later runs it at its start. That is where an
// extension adopts work that needs the sessions back (Flows' runs).
function extensionsAfterResume() {
  if (REG.resumed) return;
  REG.resumed = true;
  for (const entry of REG.loaded.values()) {
    if (entry.running) guard(entry, 'afterResume', () => entry.lifecycle.afterResume?.(entry.ctx));
  }
}

function deactivate(entry) {
  if (!entry.running) return;
  entry.running = false;
  unsubscribeExtension(entry.id);
  unregisterAgentExtension(AGENT_PREFIX + entry.id);
  guard(entry, 'stop', () => entry.lifecycle.stop?.());
}

function notify() {
  try { REG.notify?.(); } catch (_) { /* a dashboard push is best effort */ }
}

// Serialised: two reloads of the same folder must not interleave their stop / start.
function serial(task) {
  const run = REG.queue.then(task, task);
  REG.queue = run.catch(() => {});
  return run;
}

async function reloadNow(id) {
  listenToSettings();
  for (const [dir, r] of REG.rejected) if (r.id === id) REG.rejected.delete(dir);
  const old = REG.loaded.get(id);
  const { winner, shadowed } = locate(id);
  for (const s of shadowed) REG.rejected.set(s.dir, { ...s, error: 'duplicate id: a bundled extension has it' });
  const scan = winner ? scanFolder(winner) : null;
  if (scan && !scan.error) scan.error = pageClash(scan);

  if (scan && !scan.error && old && old.hash === scan.hash && old.dir === scan.dir) return { id, state: 'unchanged' };

  let next = null;
  // Its settings first: the API factory and start() may read them.
  if (scan && !scan.error) scan.error = registerSettings(scan);
  if (scan && !scan.error) {
    try { next = await loadExtension(scan); } catch (e) { scan.error = 'load: ' + (e?.message || e); }
    if (next) { scan.error = toolClash(next); if (scan.error) next = null; }
  }
  // The new version is fully loaded (page compiled) before the old one stops: the gap is a few ms.
  if (old) deactivate(old);
  REG.loaded.delete(id);
  // Not loaded: its keys are nobody's, so they leave the settings and stay on disk as they are.
  if (!next) unregisterExtensionSettings(id);
  if (scan?.error) {
    REG.rejected.set(scan.dir, { id, dir: scan.dir, source: scan.source, error: scan.error });
    console.error(`[hooked] extension ${id}: rejected: ${scan.error}`);
  }
  if (next) {
    REG.loaded.set(id, next);
    if (enabled(next) && available(next)) activate(next);
    console.log(`[hooked] extension ${id}: loaded ${next.hash} (${next.source})${next.page ? `, UI ${next.page.cached ? 'cached' : `compiled in ${next.page.ms} ms`}` : ''}`);
  } else if (old && !scan) {
    console.log(`[hooked] extension ${id}: unloaded`);
  }
  notify();
  return { id, state: next ? 'loaded' : scan?.error ? 'rejected' : 'removed' };
}

function reloadExtension(id) {
  if (!EXTENSION_ID.test(String(id || ''))) return Promise.reject(new Error('invalid extension id'));
  return serial(() => reloadNow(id));
}

function idsOnDisk() {
  return [...new Set(roots().flatMap(candidateFolders).map((f) => f.id))].sort();
}

function bootExtensions({ service = false, watch = false } = {}) {
  REG.service = !!service;
  REG.booted = true;
  REG.booting = true;
  onSessionArchived('extensions', (sessionId) => emitExtensionEvent('session:archived', { sessionId }));
  REG.ready = (async () => {
    try {
      for (const id of [...new Set([...idsOnDisk(), ...REG.loaded.keys()])]) await reloadExtension(id);
      if (watch) watchRoots();
      pruneCache();
    } finally {
      REG.booting = false;
    }
  })();
  return REG.ready;
}

// Each version of an extension leaves its copy and its compiled UI in extension-cache/<id>/. Once
// a week old, what the loaded version does not use goes. The age matters: another hooked on the
// same data dir (`npm run live` of another checkout) may run, and serve, another version.
const CACHE_MAX_AGE_MS = 7 * 24 * 3600_000;
function pruneCache(now = Date.now()) {
  for (const entry of REG.loaded.values()) {
    const dir = path.join(CACHE_DIR, entry.id);
    const keep = new Set([entry.hash, entry.page?.key].filter(Boolean));
    let names = [];
    try { names = fs.readdirSync(dir); } catch (_) { continue; }
    for (const name of names) {
      if (keep.has(name)) continue;
      const p = path.join(dir, name);
      try {
        if (now - fs.statSync(p).mtimeMs > CACHE_MAX_AGE_MS) fs.rmSync(p, { recursive: true, force: true });
      } catch (_) { /* gone already */ }
    }
  }
}

// A cold boot compiles every UI (tens of seconds): a session launched meanwhile would miss the
// tools of the extensions not loaded yet, for its whole life.
function extensionsBooting() {
  return !!REG.booting;
}

function extensionsReady() {
  return REG.ready ?? Promise.resolve();
}

// Starts the extensions switched on, stops the ones switched off. No restart.
function applyExtensionSettings(settings = readSettings()) {
  if (!REG.booted) return;
  for (const entry of REG.loaded.values()) {
    if (enabled(entry, settings) && available(entry)) activate(entry);
    else deactivate(entry);
  }
  notify();
}

// `npm run live`: an edit in an extension folder reloads that extension.
function watchRoots() {
  for (const w of REG.watchers.splice(0)) { try { w.close(); } catch (_) {} }
  const timers = new Map();
  for (const root of roots()) {
    try {
      fs.mkdirSync(root.dir, { recursive: true });
      const w = fs.watch(root.dir, { recursive: true }, (_ev, file) => {
        const id = String(file || '').split(path.sep)[0];
        if (!EXTENSION_ID.test(id)) return;
        clearTimeout(timers.get(id));
        timers.set(id, setTimeout(() => { timers.delete(id); reloadExtension(id).catch(() => {}); }, 300));
      });
      w.unref?.();
      REG.watchers.push(w);
    } catch (_) { /* a missing root is picked up at the next boot */ }
  }
}

function setExtensionsNotifier(fn) {
  REG.notify = fn;
}

// ── Queries ───────────────────────────────────────────────────────────────────────────────────

function isActive(entry, settings) {
  return entry.running && enabled(entry, settings) && !entry.errors.length;
}

// The capability an enabled provider must have for the page or section to show. `claudeAccount: true`
// is the older spelling of 'account'.
const requiredCapability = (o) => (o && (o.requiresCapability || (o.claudeAccount === true ? 'account' : null))) || null;

function describe(entry, settings) {
  const m = entry.manifest;
  const section = m.contributes?.settingsSection;
  return {
    id: entry.id, label: m.label, version: m.version || '', description: m.description || '', icon: m.icon || 'package',
    page: m.page || null,
    requiresCapability: requiredCapability(m),
    pageModule: entry.page?.url || null,
    settingsSection: section ? { ...section, requiresCapability: requiredCapability(section) } : null,
    settingsModule: entry.page?.settingsUrl || null,
    window: m.contributes?.window || null,
    windowModule: entry.page?.windowUrl || null,
    lens: m.contributes?.lens || null,
    lensModule: entry.page?.lensUrl || null,
    toolChip: m.contributes?.toolChip || [],
    codeBlock: m.contributes?.codeBlock || [],
    reviewFilter: m.contributes?.reviewFilter || [],
    desktop: m.desktop || null,
    settings: formEntries(entry.settingsSpec),
    sessionMenu: m.contributes?.sessionMenu || [],
    source: entry.source, legacy: false, origin: readOrigin(entry.dir), hash: entry.hash,
    enabled: enabled(entry, settings), available: available(entry), active: isActive(entry, settings),
    tools: entry.tools,
    errors: entry.errors,
    uiError: entry.uiError || null,
  };
}

function readOrigin(dir) {
  try { return JSON.parse(fs.readFileSync(path.join(dir, '.origin.json'), 'utf8')); } catch (_) { return null; }
}

// Folders whose disk state differs from what runs, read at request time.
function pendingOnDisk() {
  const out = [];
  for (const f of roots().flatMap(candidateFolders)) {
    const e = REG.loaded.get(f.id);
    if (REG.rejected.has(f.dir)) continue;
    if (!e) { if (locate(f.id).winner?.dir === f.dir) out.push({ id: f.id, dir: f.dir, state: 'on disk, not loaded yet' }); continue; }
    if (e.dir === f.dir && folderHash(f.dir) !== e.hash) out.push({ id: f.id, dir: f.dir, state: 'changed on disk, not reloaded yet' });
  }
  for (const e of REG.loaded.values()) {
    if (!fs.existsSync(path.join(e.dir, 'extension.json'))) out.push({ id: e.id, dir: e.dir, state: 'removed from disk, still loaded' });
  }
  return out;
}

function listExtensions(settings = readSettings()) {
  return {
    api: EXTENSION_API,
    dir: installedRoot(),
    extensions: [...REG.loaded.values()].sort((a, b) => a.id.localeCompare(b.id)).map((e) => describe(e, settings)),
    rejected: [...REG.rejected.values()].map(({ id, dir, source, error }) => ({ id, dir, source, error, origin: readOrigin(dir) })),
    pending: pendingOnDisk(),
  };
}

function extensionEnabled(id, settings = readSettings()) {
  const e = REG.loaded.get(id);
  return !!e && enabled(e, settings);
}

function enabledExtensionIds(settings = readSettings()) {
  return [...REG.loaded.values()].filter((e) => isActive(e, settings)).map((e) => e.id).sort();
}

function extensionAvailability() {
  return Object.fromEntries([...REG.loaded.values()].map((e) => [e.id, available(e)]));
}

// `toolsWhen` names a key of hooked's settings (dotted path) that must be true at launch for the
// extension's tools to be offered: a feature whose tools always depended on a setting
// (Show your work → showWork) keeps that behaviour.
function toolsWanted(entry, settings) {
  const key = entry.manifest.toolsWhen;
  return !key || key.split('.').reduce((o, k) => (o == null ? o : o[k]), settings) === true;
}

function extensionToolFiles(settings = readSettings()) {
  return [...REG.loaded.values()]
    .filter((e) => isActive(e, settings) && e.tools.length && toolsWanted(e, settings))
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((e) => ({ id: e.id, order: e.manifest.page?.order ?? 1000, file: path.join(e.srcDir, 'tools.cjs') }));
}

// The tools.cjs every new session loads, in the order its engine has always seen them: by id for
// the MCP server, by navigation order for pi (its per-module packages loaded in that order).
// Changing either would change the prompt prefix of every session.
function sessionToolFiles(order = 'id', settings = readSettings()) {
  const files = extensionToolFiles(settings);
  if (order === 'page') files.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return files.map((x) => x.file);
}

// Text the active extensions add to the MCP server's instructions (lifecycle
// `instructions(settings)` with hooked's settings at launch, a string or nothing), by id, joined by a blank line. Decided at launch, like the tools; it is part
// of the prompt prefix of the sessions launched afterwards.
function sessionInstructions(settings = readSettings()) {
  return [...REG.loaded.values()]
    .filter((e) => isActive(e, settings) && typeof e.lifecycle.instructions === 'function')
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((e) => guard(e, 'instructions', () => e.lifecycle.instructions(settings)))
    .filter((t) => typeof t === 'string' && t)
    .join('\n\n');
}

// Status tags some feature owns (`incognito`, and extension.json `contributes.tags`: GitHub's
// pr-approved…): tag suggestions leave them out. Listed for every loaded extension, on or off: the
// tags stay on sessions after it is switched off.
function reservedTags() {
  return [...new Set(['incognito', ...[...REG.loaded.values()].flatMap((e) => e.manifest.contributes?.tags || [])])].sort();
}

// A manual "Suggest tags" (POST /api/tags { suggest }): asked to the first active extension, by id,
// whose lifecycle has `suggestTags(sessionId)` (→ the session's tags). null when none does.
async function suggestSessionTags(sessionId, settings = readSettings()) {
  const entry = [...REG.loaded.values()].sort((a, b) => a.id.localeCompare(b.id))
    .find((e) => isActive(e, settings) && typeof e.lifecycle.suggestTags === 'function');
  return entry ? { tags: await entry.lifecycle.suggestTags(sessionId) } : null;
}

function extensionLabel(id) {
  return REG.loaded.get(id)?.manifest.label || id;
}

// ── HTTP ──────────────────────────────────────────────────────────────────────────────────────

const jsonError = (status, error, extra = {}) => Response.json({ ok: false, error, ...extra }, { status });

// The route of an api.js map for `rest`: an exact key first, then the longest prefix key ending in
// `/*` (`'tunnel/*'` serves `tunnel/abc/chunk`), whose handler gets `{ path }`, the part after the
// prefix (`abc/chunk`). A path with a `..` or `.` segment never matches a prefix route.
function matchRoute(routes, rest) {
  if (Object.hasOwn(routes, rest)) return { route: routes[rest], params: {} };
  if (rest.split('/').some((seg) => seg === '..' || seg === '.')) return null;
  let best = null;
  for (const key of Object.keys(routes)) {
    if (!key.endsWith('/*')) continue;
    const prefix = key.slice(0, -1);
    if (rest.startsWith(prefix) && rest.length > prefix.length && (!best || prefix.length > best.prefix.length)) best = { prefix, key };
  }
  return best ? { route: routes[best.key], params: { path: rest.slice(best.prefix.length) } } : null;
}

// /api/<id>/<rest>: null when no extension has that id (the caller answers its usual 404).
async function dispatchExtensionRoute(id, rest, request) {
  if (!REG.loaded.has(id) && extensionsBooting()) await extensionsReady().catch(() => {});
  const entry = REG.loaded.get(id);
  if (!entry) return null;
  if (!enabled(entry)) return jsonError(404, `the ${entry.manifest.label} extension is off (Settings → Extensions)`, { code: 'extension_off' });
  const found = matchRoute(entry.routes, rest || '');
  if (!found) return jsonError(404, 'not found');
  const handler = found.route[request.method];
  if (typeof handler !== 'function') return jsonError(405, 'method not allowed');
  try {
    return await handler(request, entry.ctx, found.params);
  } catch (e) {
    console.error(`[hooked] extension ${id}: ${request.method} /api/${id}/${rest}: ${e?.stack || e}`);
    return jsonError(500, e?.message || String(e));
  }
}

// For a core route that belongs to an extension's feature but stays in the core (cf. docs/extensions.md,
// "Compatibility forwards"): the 404 `extension_off` its own routes answer while it is off, or null.
async function extensionOffResponse(id) {
  if (!REG.loaded.has(id) && extensionsBooting()) await extensionsReady().catch(() => {});
  const entry = REG.loaded.get(id);
  if (!entry) return jsonError(404, 'not found');
  if (!enabled(entry)) return jsonError(404, `the ${entry.manifest.label} extension is off (Settings → Extensions)`, { code: 'extension_off' });
  return null;
}

// Calls an extension's route from the core, for a client that still uses a core URL (a
// compatibility forward, removed once that client moves). `search` is the query string (`?a=b`).
// → { status, data }, or null when no
// extension has that id. An extension switched off answers 404 `extension_off`, as its own URL does.
async function callExtensionRoute(id, rest, { method = 'GET', body, search = '' } = {}) {
  const init = body === undefined ? { method } : { method, body: JSON.stringify(body), headers: { 'content-type': 'application/json' } };
  const res = await dispatchExtensionRoute(id, rest, new Request(`http://hooked.local/api/${id}${rest ? '/' + rest : ''}${search}`, init));
  if (!res) return null;
  let data = null;
  try { data = await res.json(); } catch (_) { /* not JSON */ }
  return { status: res.status, data };
}

// The automatic form of one extension (the settings.json keys with a label) and its values.
function getExtensionSettings(id) {
  const entry = REG.loaded.get(id);
  if (!entry) return null;
  return { schema: formEntries(entry.settingsSpec), values: ownSettings(id) };
}

// The form's save: → { values } or { errors } (per key). Keys outside the form are dropped; the
// values land in hooked's settings.json, and applySettings follows from the write.
function saveExtensionSettings(id, input) {
  const entry = REG.loaded.get(id);
  if (!entry) return { errors: { _: 'unknown extension' } };
  const form = new Set(formEntries(entry.settingsSpec).map((f) => f.key));
  const values = {};
  const errors = {};
  for (const [key, v] of Object.entries(input && typeof input === 'object' ? input : {})) {
    if (!form.has(key)) continue;
    const err = checkSetting(entry.settingsSpec[key], v);
    if (err) errors[key] = err;
    else values[key] = v;
  }
  if (Object.keys(errors).length) return { errors };
  if (Object.keys(values).length) writeOwnSettings(id, values);
  notify();
  return { values: ownSettings(id) };
}

// Whether an extension's `toolsWhen` setting lets its tools be offered now: the core's routes that
// stay with a feature of an extension (/api/pr-approval) answer with it.
function extensionToolsOn(id, settings = readSettings()) {
  const entry = REG.loaded.get(id);
  return !!entry && enabled(entry, settings) && toolsWanted(entry, settings);
}

export {
  matchRoute,
  bootExtensions, extensionsBooting, extensionsReady, extensionsAfterResume, reloadExtension, applyExtensionSettings, listExtensions, extensionEnabled,
  enabledExtensionIds, extensionAvailability, extensionToolFiles, sessionToolFiles, sessionInstructions, reservedTags, suggestSessionTags, extensionLabel, dispatchExtensionRoute, callExtensionRoute, extensionOffResponse,
  getExtensionSettings, saveExtensionSettings, extensionToolsOn, setExtensionsNotifier, emitExtensionEvent,
  extensionPageFile,
};
