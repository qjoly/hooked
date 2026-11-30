/*
 * pi's model-provider logins (Mistral, Anthropic, OpenAI…), from the Accounts panel: the same PTY
 * flow as `claude auth login` (account.js), on `pi auth login <provider> --no-browser`.
 *
 * pi has two flows behind that one command: an OAuth provider prints a URL and waits for the code
 * to be pasted back; an API-key provider (Mistral) prompts for the key. The snapshot says which
 * (`url` / `needsPaste` / `needsKey`), and a key typed back is masked in the output it returns.
 *
 * Logins live in pi's agent dir (~/.pi/agent/auth.json, or the provider's `agentDir`): the pi-based
 * providers that share a dir share their logins, so they are grouped by dir.
 */
import cp from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { HOME, PI_AGENT_DIR } from './config.js';
import { loginEnv } from './agent.js';
import { providerConfigs } from './providers.js';
import { resolvePiBin, piBinaryAvailable, piEnvFor, piCatalogFor } from './piAgent.js';
import { clearPiCatalog } from './piCatalog.js';
import { stripCliAnsi, parseAuthUrl, wantsPaste } from './mcp.js';

const LOGIN_TIMEOUT_MS = 10 * 60_000;
const STATUS_TTL_MS = 60_000;
const PROVIDER_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
// Shown even before any login: what hooked's pi integration was built for.
const ALWAYS = ['mistral'];

const REG = (globalThis[Symbol.for('hooked.piAccounts')] ??= { logins: new Map(), status: new Map(), known: new Map() });

const bad = (msg) => Object.assign(new Error(msg), { code: 400 });
const expand = (p) => (p && p.startsWith('~/') ? path.join(HOME, p.slice(2)) : p);

// pi-based providers grouped by agent dir: [{ key, dir, label, provider }].
export function piProfiles(configs = providerConfigs()) {
  const out = new Map();
  for (const p of configs.filter((c) => c.engine === 'pi')) {
    const dir = expand(p.agentDir) || PI_AGENT_DIR;
    if (!out.has(dir)) out.set(dir, { key: p.id, dir, label: p.label || p.id, provider: p });
  }
  return [...out.values()];
}

function profileOf(key) {
  const p = piProfiles().find((x) => x.key === key);
  if (!p) throw bad('unknown pi provider');
  return p;
}

async function envOf(profile) {
  return piEnvFor({ ...process.env, ...(await loginEnv()) }, profile.provider);
}

function run(bin, args, env, timeout = 20_000) {
  return new Promise((resolve) => {
    cp.execFile(bin, args, { env, timeout, encoding: 'utf8', maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout || ''), err: String(stderr || '') });
    });
  });
}

// "Providers: a, b, c" from pi's own refusal of an unknown provider: pi has no list command.
export function parseKnownProviders(text) {
  const m = /Providers:\s*([^\n]+)/.exec(stripCliAnsi(text));
  return m ? m[1].split(',').map((s) => s.trim()).filter((s) => PROVIDER_RE.test(s)) : [];
}

async function knownProviders(profile, env) {
  const bin = resolvePiBin(profile.provider);
  const c = REG.known.get(bin);
  if (c) return c;
  const r = await run(bin, ['auth', 'login', '__hooked_list__'], env, 10_000);
  const list = parseKnownProviders(r.out + r.err);
  if (list.length) REG.known.set(bin, list);
  return list;
}

// Providers with something stored in auth.json (never the values).
export function storedProviders(dir) {
  try {
    const d = JSON.parse(fs.readFileSync(path.join(dir, 'auth.json'), 'utf8'));
    return Object.keys(d || {}).filter((k) => PROVIDER_RE.test(k));
  } catch (_) { return []; }
}

// `pi auth check --json` → { status: 'ready' | 'not_ready' | 'invalid', reason }.
export function parseCheck(text) {
  try {
    const d = JSON.parse(String(text || '').trim().split('\n').pop());
    return { status: d.status || 'unknown', reason: d.reason || null };
  } catch (_) { return { status: 'unknown', reason: null }; }
}

async function checkOne(profile, env, id, fresh) {
  const key = profile.dir + '|' + id;
  const c = REG.status.get(key);
  if (!fresh && c && Date.now() - c.at < STATUS_TTL_MS) return c.value;
  const r = await run(resolvePiBin(profile.provider), ['auth', 'check', '--provider', id, '--json'], env);
  const value = { id, ...parseCheck(r.out) };
  REG.status.set(key, { at: Date.now(), value });
  return value;
}

// `pi auth check` does not load extensions (pi issue #9448), so a sign-in an extension provides
// (the Mistral subscription) reads as not_ready. pi's catalog does load them and only lists models
// it can use: a provider with models there is signed in.
export function withCatalog(checked, catalogProviders) {
  if (checked.status === 'ready' || !catalogProviders.has(checked.id)) return checked;
  return { ...checked, status: 'ready', reason: 'extension' };
}

// Every pi profile with the providers worth showing: those stored, ready or in the catalog, plus ALWAYS.
export async function piAccounts({ fresh = false } = {}) {
  const out = [];
  for (const profile of piProfiles()) {
    const base = { key: profile.key, label: profile.label, dir: profile.dir };
    if (!piBinaryAvailable(profile.provider)) { out.push({ ...base, available: false, providers: [], known: [] }); continue; }
    const env = await envOf(profile);
    const catalog = await piCatalogFor(profile.provider, { ...process.env, ...(await loginEnv()) }).catch(() => []);
    const inCatalog = new Set(catalog.map((m) => m.provider));
    const ids = [...new Set([...ALWAYS, ...storedProviders(profile.dir), ...inCatalog])];
    const providers = (await Promise.all(ids.map((id) => checkOne(profile, env, id, fresh)))).map((p) => withCatalog(p, inCatalog));
    out.push({ ...base, available: true, providers, known: await knownProviders(profile, env) });
  }
  return out;
}

// ---------- login under a PTY ----------

export function wantsKey(out) {
  return /api key[^\n]*:\s*$/i.test(stripCliAnsi(out).trimEnd() + ' ');
}

function snapshot(e) {
  const done = e.done;
  return {
    id: e.id,
    profile: e.profile,
    provider: e.provider,
    url: e.url,
    done,
    exitCode: e.exitCode,
    needsKey: !done && wantsKey(e.buf),
    needsPaste: !done && !wantsKey(e.buf) && wantsPaste(e.buf),
    output: mask(stripCliAnsi(e.buf), e.secrets).slice(-4000),
  };
}

const mask = (s, secrets) => secrets.reduce((acc, x) => (x ? acc.split(x).join('••••') : acc), s);

function finish(e, exitCode) {
  if (e.done) return;
  e.done = true;
  e.exitCode = exitCode;
  clearTimeout(e.timer);
  for (const k of REG.status.keys()) if (k.startsWith(e.dir + '|')) REG.status.delete(k);
  if (exitCode === 0) clearPiCatalog();
}

export async function startPiLogin(profileKey, provider, { apiKey = false } = {}) {
  if (typeof provider !== 'string' || !PROVIDER_RE.test(provider)) throw bad('invalid provider');
  const profile = profileOf(profileKey);
  if (!piBinaryAvailable(profile.provider)) throw bad('pi is not installed');
  for (const [id, e] of REG.logins) {
    if (e.done && Date.now() - e.startedAt > 5 * 60_000) REG.logins.delete(id);
    else if (!e.done && e.dir === profile.dir) cancelPiLogin(id);
  }
  const pty = await import('node-pty');
  const env = await envOf(profile);
  const args = ['auth', 'login', provider, '--no-browser', ...(apiKey ? ['--api-key'] : [])];
  const child = pty.spawn(resolvePiBin(profile.provider), args, { name: 'xterm-256color', cols: 120, rows: 40, cwd: HOME, env });
  const e = {
    id: crypto.randomUUID(), child, buf: '', url: null, done: false, exitCode: null, secrets: [],
    startedAt: Date.now(), profile: profile.key, dir: profile.dir, provider,
  };
  e.timer = setTimeout(() => { try { child.kill(); } catch (_) {} finish(e, -1); }, LOGIN_TIMEOUT_MS);
  child.onData((d) => {
    e.buf = (e.buf + d).slice(-64 * 1024);
    if (!e.url) e.url = parseAuthUrl(e.buf);
  });
  child.onExit(({ exitCode }) => finish(e, exitCode));
  REG.logins.set(e.id, e);
  // Answer once pi has asked for something (a URL, a key, a code) or ended.
  const t0 = Date.now();
  while (!e.done && !e.url && !wantsKey(e.buf) && !wantsPaste(e.buf) && Date.now() - t0 < 8000) {
    await new Promise((r) => setTimeout(r, 100));
  }
  return snapshot(e);
}

export function piLoginStatus(id) {
  const e = REG.logins.get(String(id));
  return e ? snapshot(e) : null;
}

// A code, redirect URL or API key typed back. A key is masked from then on.
export function sendPiLoginInput(id, text) {
  const e = REG.logins.get(String(id));
  if (!e) return null;
  const v = String(text ?? '').trim();
  if (!e.done && v) {
    if (wantsKey(e.buf)) e.secrets.push(v);
    e.child.write(v + '\r');
  }
  return snapshot(e);
}

export function cancelPiLogin(id) {
  const e = REG.logins.get(String(id));
  if (!e) return null;
  try { e.child.kill(); } catch (_) { /* already gone */ }
  finish(e, -1);
  return snapshot(e);
}

export function cancelAllPiLogins() {
  let n = 0;
  for (const id of [...REG.logins.keys()]) if (!REG.logins.get(id).done && cancelPiLogin(id)) n++;
  return n;
}

export async function piLogout(profileKey, provider) {
  if (typeof provider !== 'string' || !PROVIDER_RE.test(provider)) throw bad('invalid provider');
  const profile = profileOf(profileKey);
  const r = await run(resolvePiBin(profile.provider), ['auth', 'logout', provider], await envOf(profile));
  for (const k of REG.status.keys()) if (k.startsWith(profile.dir + '|')) REG.status.delete(k);
  clearPiCatalog();
  return { ok: r.code === 0, message: stripCliAnsi(r.out + r.err).trim() };
}
