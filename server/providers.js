/*
 * Provider registry: which agents hooked can drive, and which code drives them.
 *
 *   ENGINES   (code)   claude (Agent SDK, driver code in agent.js), pi (pi RPC), acp (any Agent
 *                      Client Protocol agent), plus external engine modules dropped in the
 *                      providers folder (HOOKED_PROVIDERS_DIR, default ~/.claude/hooked/providers).
 *   PROVIDERS (config) settings.json `providers` — built-ins `claude` and `pi`, plus any custom
 *                      entry naming an engine. Everything a user can tune lives there (cf.
 *                      server/providerConfig.js and docs/providers.md).
 *
 * The rest of hooked asks this module instead of testing provider ids: `engineForSession(s)` for
 * the session store (conversation, trace, todos…), `driverFor(st)` for the live driver,
 * `providerList()` for the UI. A provider is shown when it is enabled: 'auto' = its engine detects
 * the agent on this machine (memoised 30 s), 'on' = forced, 'off' = hidden and not launchable.
 */
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { readSettings } from './settings.js';
import { HOOKED_DIR } from './config.js';
import {
  BUILTIN_PROVIDERS, resolveProviders, applyProviderOverride, mergeCapabilities, attributeSession,
  modelMatches, providerEnv,
} from './providerConfig.js';
import { claudeEngine } from './engines/claude.js';
import { piEngine } from './engines/pi.js';
import { acpEngine, AcpClient } from './engines/acp.js';
import * as journal from './engines/journal.js';

// Pinned on globalThis: under `npm run live`, Vite re-executes this module after an edit, and the
// external engines (loaded asynchronously from disk) must not vanish with it.
const REG_KEY = Symbol.for('hooked.providers.registry');
const REG = globalThis[REG_KEY] || (globalThis[REG_KEY] = {
  engines: new Map(),
  external: { dir: null, loaded: false, promise: null, errors: [], files: [] },
  detect: new Map(),
});

const ENGINE_ID_RE = /^[a-z][a-z0-9-]{0,31}$/;
const DRIVER_METHODS = ['start', 'prompt', 'cancel', 'kill'];

function registerEngine(engine, { builtin = false } = {}) {
  if (!engine || typeof engine !== 'object' || !ENGINE_ID_RE.test(engine.id || '')) {
    throw new Error('an engine needs an `id` matching ' + ENGINE_ID_RE);
  }
  const prev = REG.engines.get(engine.id);
  if (prev && prev.builtin && !builtin) throw new Error(`engine id "${engine.id}" is reserved by a built-in engine`);
  if (engine.driver) {
    for (const m of DRIVER_METHODS) {
      if (typeof engine.driver[m] !== 'function') throw new Error(`engine ${engine.id}: driver.${m}() is required`);
    }
  }
  REG.engines.set(engine.id, { ...engine, builtin: !!builtin });
  REG.detect.clear();
}

// Built-ins are (re)registered on every module evaluation, lazily: an import cycle can reach this
// module before the engine modules finished evaluating.
let builtinsReady = false;
function ensureBuiltins() {
  if (builtinsReady) return;
  builtinsReady = true;
  for (const e of [claudeEngine, piEngine, acpEngine]) registerEngine(e, { builtin: true });
}

function getEngine(id) {
  ensureBuiltins();
  return REG.engines.get(id) || null;
}

function listEngines() {
  ensureBuiltins();
  return [...REG.engines.values()];
}

// ── Providers ─────────────────────────────────────────────────────────────────────────────────
function providerConfigs() {
  let raw = {};
  try { raw = readSettings().providers || {}; } catch (_) { /* defaults */ }
  return resolveProviders(raw);
}

function getProvider(id) {
  if (!id) return null;
  return providerConfigs().find((p) => p.id === id) || null;
}

function engineOf(providerId) {
  const p = getProvider(providerId);
  return p ? getEngine(p.engine) : null;
}

// Engine of whatever names none: records from before providers existed, which are all Claude Code's.
const FALLBACK_ENGINE = BUILTIN_PROVIDERS.claude.engine;

// Engine of a scanned session (or a registry entry): its provider's, else the engine it was read by.
function engineForSession(s) {
  if (!s) return getEngine(FALLBACK_ENGINE);
  return engineOf(s.provider) || (s.engine && getEngine(s.engine)) || getEngine(FALLBACK_ENGINE);
}

// The live driver of a registry entry (null for an engine that cannot drive). The entry's own
// engine first: it is fixed at launch, and resolving the provider reads the settings.
function driverFor(st) {
  if (!st) return null;
  const e = (st.engine && getEngine(st.engine)) || engineForSession(st);
  return e && e.driver ? e.driver : null;
}

// Auto-detection, memoised 30 s per provider (it spawns `which`).
function detected(p) {
  const engine = getEngine(p.engine);
  if (!engine) return false;
  const key = p.id + '|' + (p.command || '') + '|' + (p.agentDir || '');
  const c = REG.detect.get(key);
  if (c && Date.now() - c.at < 30_000) return c.value;
  let value = false;
  try { value = typeof engine.detect === 'function' ? !!engine.detect(p) : true; } catch (_) { value = false; }
  REG.detect.set(key, { at: Date.now(), value });
  return value;
}

function isEnabled(p) {
  return applyProviderOverride(detected(p), p.enabled);
}

// { [id]: boolean } — enabled providers after detection + settings. Historical shape: the UI and
// the desktop app read `.claude` / `.pi`, and every other provider simply adds a key.
function configuredProviders() {
  const out = {};
  for (const p of providerConfigs()) out[p.id] = isEnabled(p);
  return out;
}

function isProviderEnabled(id) {
  const p = getProvider(id);
  return !!p && isEnabled(p);
}

// Why `id` cannot be launched right now (a sentence for a 400), or null.
// `resume`: the launch continues an existing session (resume after a restart, Resume, fork). A
// provider switched off takes no new session but still resumes its own: "off" hides a provider
// from the launch pickers, not from the history, and a restart must not strand its sessions.
function providerLaunchError(id, { resume = false } = {}) {
  const p = getProvider(id);
  if (!p) return `unknown provider: ${id}`;
  if (p.enabled === 'off' && !resume) return `the ${id} provider is disabled in the hooked settings (providers.${id} = "off")`;
  const engine = getEngine(p.engine);
  if (!engine) {
    return REG.external.loaded
      ? `provider ${id} uses engine "${p.engine}", which is not installed (no such module in ${externalDir()})`
      : `provider ${id} uses engine "${p.engine}", which is still loading`;
  }
  if (!engine.driver) return `engine ${p.engine} cannot drive sessions`;
  const why = typeof engine.available === 'function' ? engine.available(p) : null;
  return why || null;
}

// A request that names no provider predates providers: it meant Claude Code (desktop, Android).
const LEGACY_PROVIDER = Object.keys(BUILTIN_PROVIDERS).find((k) => BUILTIN_PROVIDERS[k].engine === FALLBACK_ENGINE);

// Provider for a launch that names none: settings.defaultProvider when it is usable, else the
// first enabled provider whose engine can drive (built-ins come first, so Claude when enabled).
function defaultProviderId() {
  let wanted = null;
  try { wanted = readSettings().defaultProvider || null; } catch (_) {}
  const all = providerConfigs();
  const usable = (p) => isEnabled(p) && !!(getEngine(p.engine) || {}).driver;
  const hit = all.find((p) => p.id === wanted && usable(p)) || all.find(usable);
  return hit ? hit.id : (wanted || LEGACY_PROVIDER);
}

// The MCP hook of a provider's engine ({ provider, mcp }), or null without one or the capability.
function mcpFor(providerId) {
  const p = getProvider(providerId || LEGACY_PROVIDER);
  const engine = p ? getEngine(p.engine) : null;
  if (!engine || !engine.mcp || !providerCapabilities(p).mcp) return null;
  return { provider: p, mcp: engine.mcp };
}

// Skill folders of a provider ('all': every enabled provider, a folder listed once, under the first
// provider that reads it). Each root: { root, source, project?, plugin?, enabled?, provider }.
// `plugins`: one of them loads plugins (learned skills reach it).
function skillRootsFor(providerId, cwds = []) {
  const projects = [...new Set(cwds || [])].filter((c) => typeof c === 'string' && path.isAbsolute(c)).slice(0, 100);
  const configs = providerConfigs();
  const picked = providerId === 'all'
    ? configs.filter((p) => isEnabled(p))
    : [getProvider(providerId || LEGACY_PROVIDER)].filter(Boolean);
  const roots = [];
  const seen = new Set();
  let plugins = false;
  for (const p of picked) {
    const engine = getEngine(p.engine);
    const caps = providerCapabilities(p);
    if (!engine || typeof engine.skillRoots !== 'function' || !caps.skills) continue;
    if (caps.plugins) plugins = true;
    for (const r of engine.skillRoots(p, projects) || []) {
      if (!r || !r.root || seen.has(r.root)) continue;
      seen.add(r.root);
      roots.push({ ...r, provider: p.id });
    }
  }
  return { roots, plugins };
}

const shellQuote = (v) => "'" + String(v).replace(/'/g, "'\\''") + "'";

// Shell line that resumes a session by hand (`cd <dir> && <engine command>`), or null.
function sessionResumeCommand(s) {
  if (!s || !s.id) return null;
  const engine = engineForSession(s);
  let cmd = null;
  try { cmd = engine && typeof engine.resumeCommand === 'function' ? engine.resumeCommand(s, getProvider(s.provider)) : null; } catch (_) { cmd = null; }
  if (!cmd) return null;
  const dir = s.project || s.cwd || '';
  return dir ? `cd ${shellQuote(dir)} && ${cmd}` : cmd;
}

// An engine's capabilities for one provider: `capabilitiesFor(provider)` when the engine depends on
// the provider's options (pi with or without hooked's package), else its static set.
function engineCaps(engine, p) {
  if (!engine) return null;
  return typeof engine.capabilitiesFor === 'function' ? engine.capabilitiesFor(p) : engine.capabilities;
}

function capabilitiesOf(providerId) {
  return providerCapabilities(getProvider(providerId));
}

// Same, from a resolved provider config (no settings read).
function providerCapabilities(p) {
  const engine = p ? getEngine(p.engine) : null;
  return mergeCapabilities(engineCaps(engine, p), p && p.capabilities);
}

// A scanned session's: its provider's, else its engine's (a provider no longer configured).
function sessionCapabilities(s) {
  const p = s && getProvider(s.provider);
  return p ? providerCapabilities(p) : mergeCapabilities(engineCaps(engineForSession(s), null), null);
}

// The sign-in hook of a provider ({ provider, accounts }), or null when it has none or it is off.
function accountsFor(providerId) {
  const p = getProvider(providerId);
  const engine = p ? getEngine(p.engine) : null;
  if (!engine || !engine.accounts || typeof engine.accounts.list !== 'function') return null;
  return mergeCapabilities(engineCaps(engine, p), p.capabilities).accounts ? { provider: p, accounts: engine.accounts } : null;
}

// Providers with the same scope share their logins: the Accounts panel shows them once.
function accountsScope(engine, p, caps) {
  if (!caps.accounts || !engine || !engine.accounts || typeof engine.accounts.list !== 'function') return null;
  const scope = typeof engine.accounts.scope === 'function' ? engine.accounts.scope(p) : null;
  return engine.id + ':' + (scope || p.id);
}

// Provider list for the UI (GET /api/providers, /api/sessions → providerList).
function providerList() {
  const def = defaultProviderId();
  return providerConfigs().map((p) => {
    const engine = getEngine(p.engine);
    const capabilities = mergeCapabilities(engineCaps(engine, p), p.capabilities);
    return {
      id: p.id,
      engine: p.engine,
      engineLabel: engine ? engine.label || engine.id : null,
      engineMissing: !engine,
      builtin: p.builtin,
      label: p.label,
      short: p.short,
      color: p.color,
      description: p.description || null,
      mode: p.enabled,
      detected: engine ? detected(p) : false,
      enabled: engine ? isEnabled(p) : false,
      mcpKind: engine ? engine.mcpKind || null : null,
      skillsKind: engine ? engine.skillsKind || null : null,
      defaultModel: p.defaultModel || null,
      defaultEffort: p.defaultEffort || null,
      // Its launches take hooked's Settings → New session defaults (defaultModel / Effort / Mode).
      settingsDefaults: !!(engine && engine.settingsDefaults),
      // It can run hooked's utility calls (server/oneShot.js).
      oneShot: !!(engine && typeof engine.oneShot === 'function'),
      isDefault: p.id === def,
      // The provider of records that name none.
      legacy: p.id === LEGACY_PROVIDER,
      models: p.models || null,
      hiddenModels: p.hiddenModels || null,
      // Settings key of the hide list shared by the engine's providers (their own `hiddenModels` adds to it).
      hiddenModelsSetting: (engine && engine.hiddenModelsSetting) || null,
      mcp: engine && engine.mcp && capabilities.mcp && typeof engine.mcp.descriptor === 'function' ? engine.mcp.descriptor(p) : null,
      capabilities,
      accountsScope: accountsScope(engine, p, capabilities),
    };
  });
}

// Launch options of a provider for the pickers ({ models, activeModel, thinkingLevels, modes }).
async function providerOptions(id) {
  const p = getProvider(id);
  if (!p) return { provider: id, error: 'unknown provider', models: [], thinkingLevels: [], modes: [] };
  const e = getEngine(p.engine);
  if (!e) return { provider: id, error: `engine ${p.engine} is not installed`, models: [], thinkingLevels: [], modes: [] };
  let opts = {};
  try { opts = typeof e.options === 'function' ? (await e.options(p)) || {} : {}; } catch (err) { opts = { error: (err && err.message) || String(err) }; }
  return { models: [], thinkingLevels: [], modes: [], ...opts, provider: id };
}

// ── Sessions of every provider ────────────────────────────────────────────────────────────────
// Providers sharing an engine AND a session store (pi providers on the same agent dir) form one
// store: scanned once, each session attributed by its model (attributeSession). Disabled providers
// count: switching a provider off hides it from the launch pickers, not the history.
function providerStores() {
  const groups = new Map(); // engineId|storeKey -> { engine, providers }
  for (const p of providerConfigs()) {
    const engine = getEngine(p.engine);
    if (!engine) continue;
    const key = engine.id + '|' + (typeof engine.storeKey === 'function' ? engine.storeKey(p) : '');
    const g = groups.get(key) || { engine, providers: [] };
    g.providers.push(p);
    groups.set(key, g);
  }
  return [...groups.values()];
}

// Provider id of a session (or trashed entry) read from a store.
function attributeIn({ engine, providers }, s) {
  if (providers.length === 1) return providers[0].id;
  return attributeSession(providers, typeof engine.modelRef === 'function' ? engine.modelRef(s) : s.model);
}

function scanProviderSessions() {
  const out = [];
  const seen = new Set();
  for (const store of providerStores()) {
    const { engine, providers } = store;
    if (typeof engine.scan !== 'function') continue;
    let list = [];
    try { list = engine.scan(providers[0]) || []; } catch (e) { console.warn(`[hooked] ${engine.id} scan: ${(e && e.message) || e}`); }
    for (const s of list) {
      if (!s || !s.id || seen.has(s.id)) continue;
      seen.add(s.id);
      s.provider = attributeIn(store, s);
      s.engine = engine.id;
      out.push(s);
    }
  }
  return out;
}

// ── External engines ──────────────────────────────────────────────────────────────────────────
function externalDir() {
  return process.env.HOOKED_PROVIDERS_DIR || path.join(HOOKED_DIR, 'providers');
}

// What an external module gets to build on: the journal store (free session list / conversation
// / trace / trash), the ACP client, and the config helpers.
const ENGINE_API = Object.freeze({
  journal,
  AcpClient,
  providerEnv,
  modelMatches,
  log: (...a) => console.log('[hooked:provider]', ...a),
});

// A module exports its engine as `default`, as `engine`, or as `createEngine(api)` (sync or async).
async function engineFromModule(mod) {
  if (mod && typeof mod.createEngine === 'function') return mod.createEngine(ENGINE_API);
  if (mod && typeof mod.default === 'function') return mod.default(ENGINE_API);
  return (mod && (mod.engine || mod.default)) || null;
}

// Loads every `*.js` / `*.mjs` file (or folder with an index.js / index.mjs) of the providers
// folder. Idempotent; called at boot (hooks.server.js) before driven sessions are resumed. Errors
// are kept for the settings page instead of failing the boot.
function loadExternalEngines(dir = externalDir(), { force = false } = {}) {
  ensureBuiltins();
  if (REG.external.promise && !force && REG.external.dir === dir) return REG.external.promise;
  REG.external.dir = dir;
  REG.external.loaded = false;
  REG.external.errors = [];
  REG.external.files = [];
  REG.external.promise = (async () => {
    let entries = [];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { entries = []; }
    for (const ent of entries) {
      let file = null;
      if (ent.isFile() && /\.(m?js)$/.test(ent.name)) file = path.join(dir, ent.name);
      else if (ent.isDirectory()) {
        file = ['index.mjs', 'index.js'].map((f) => path.join(dir, ent.name, f)).find((f) => fs.existsSync(f)) || null;
      }
      if (!file) continue;
      try {
        const url = pathToFileURL(file).href + (force ? `?t=${Date.now()}` : '');
        const mod = await import(/* @vite-ignore */ url);
        const engine = await engineFromModule(mod);
        if (!engine) throw new Error('the module exports no engine (default, `engine` or `createEngine`)');
        registerEngine(engine);
        REG.external.files.push({ file, engine: engine.id });
      } catch (e) {
        REG.external.errors.push({ file, error: (e && e.message) || String(e) });
        console.warn(`[hooked] provider module ${file}: ${(e && e.message) || e}`);
      }
    }
    REG.external.loaded = true;
    return REG.external.files;
  })();
  return REG.external.promise;
}

function externalEngineStatus() {
  return { dir: REG.external.dir || externalDir(), loaded: REG.external.loaded, files: REG.external.files, errors: REG.external.errors };
}

export {
  applyProviderOverride, configuredProviders, BUILTIN_PROVIDERS,
  registerEngine, getEngine, listEngines, providerConfigs, getProvider, engineOf, engineForSession, driverFor,
  isProviderEnabled, providerLaunchError, defaultProviderId, mcpFor, skillRootsFor, sessionResumeCommand, capabilitiesOf, providerCapabilities, sessionCapabilities, accountsFor, providerList, providerOptions,
  providerStores, attributeIn, scanProviderSessions, loadExternalEngines, externalEngineStatus, externalDir,
};
