/*
 * Node-side enrollment: what `mise run hub-join` / `hub-status` / `hub-leave` do
 * (scripts/hub-*.mjs are thin wrappers around runJoin / runStatus / runLeave).
 *
 * Runs under plain node, outside Vite: node stdlib and pure helpers only. Never import
 * modules/index.js, server/auth.js or anything that reaches import.meta.glob from here.
 *
 *   join   POST {hub}/api/hub/enroll { code, nodeId, label } → { ok, nodeId, token }
 *          → HOOKED_DIR/hub-token + HOOKED_DIR/hub.json (0600, tmp + rename)
 *          → the node extension on (and multiMachineDrive with --drive), through the running
 *            hooked's API (which also makes the node
 *            re-read hub.json and connect), else straight into settings.json (restart needed)
 *          → poll /api/node/info until the tunnel is connected (~20 s)
 *   join --direct <url>   optional direct mode: the hub will call this node at <url>. A hub→node
 *          token is generated here, sent in the enroll request ({ mode: 'direct', url, hubToken });
 *          hub.json gets "mode": "direct" and only its sha256 (hubTokenHash). Refused while this
 *          hooked's auth is off: the token would protect nothing.
 *   status hub.json summary + the live tunnel state; exit 0 only when connected
 *   leave  POST {hub}/api/hub/tunnel/leave (best effort) → delete hub.json + hub-token
 *          → POST /api/settings {} so the running node drops the tunnel. The node extension
 *            stays on: this instance may be a hub too.
 *
 * Every function takes its environment (env, output, timings) as parameters so the tests can run
 * it against a temporary HOOKED_DATA_DIR and stub servers.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { NODE_ID_RE, hubUrlProblem, normalizeHubUrl, isLoopbackHost } from './hubUrl.js';

export class UsageError extends Error {}

const ALLOW_OFF = { terminal: false, runCommand: false, launch: false, bypassPermissions: false };

export const hookedDir = (env = process.env) => env.HOOKED_DATA_DIR || path.join(os.homedir(), '.claude', 'hooked');
export const hubFilePath = (env) => path.join(hookedDir(env), 'hub.json');
export const tokenFilePath = (env) => path.join(hookedDir(env), 'hub-token');
export const settingsFilePath = (env) => path.join(hookedDir(env), 'settings.json');
const expandHome = (p) => (typeof p === 'string' && p.startsWith('~/') ? path.join(os.homedir(), p.slice(2)) : p);

/**
 * Minimal argv parser. spec: { flagName: 'string' | 'boolean' }. `--x v` and `--x=v` both work.
 * → { positional: [...], flags: {...} }; throws UsageError on an unknown or valueless flag.
 */
export function parseArgs(argv, spec) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h') { flags.help = true; continue; }
    if (!a.startsWith('--') || a === '--') { if (a !== '--') positional.push(a); continue; }
    const eq = a.indexOf('=');
    const name = a.slice(2, eq === -1 ? undefined : eq);
    const type = name === 'help' ? 'boolean' : spec[name];
    if (!type) throw new UsageError(`unknown option --${name}`);
    if (type === 'boolean') {
      if (eq !== -1) throw new UsageError(`--${name} takes no value`);
      flags[name] = true;
    } else {
      const v = eq !== -1 ? a.slice(eq + 1) : argv[++i];
      if (v === undefined || (eq === -1 && v.startsWith('--'))) throw new UsageError(`--${name} needs a value`);
      flags[name] = v;
    }
  }
  return { positional, flags };
}

// Write `content` to `file` atomically (tmp file in the same directory + rename), mode 0600.
export function writeFileAtomic(file, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode, flag: 'wx' });
    fs.chmodSync(tmp, mode);
    fs.renameSync(tmp, file);
  } catch (e) {
    try { fs.unlinkSync(tmp); } catch (_) { /* already gone */ }
    throw e;
  }
}

// A JSON file's content, null when absent; throws on an unreadable or invalid file.
export function readJsonFile(file) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { if (e.code === 'ENOENT') return null; throw new Error(`cannot read ${file}: ${e.code || e.message}`); }
  try { return JSON.parse(raw); } catch (e) { throw new Error(`${file} is not valid JSON: ${e.message}`); }
}

// The error text of a failed HTTP response: the JSON body's `error`/`message`, else the status.
async function responseError(res) {
  let text = '';
  try { text = await res.text(); } catch (_) { /* no body */ }
  try { const j = JSON.parse(text); if (j && (j.error || j.message)) return String(j.error || j.message); } catch (_) { /* not JSON */ }
  return text.trim().slice(0, 200) || `HTTP ${res.status}`;
}

const netError = (e) => e?.cause?.code || e?.cause?.message || (e?.name === 'TimeoutError' ? 'timed out' : e?.message) || String(e);

/**
 * POST {hub}/api/hub/enroll. → { ok: true, nodeId, token } | { ok: false, status, error }
 * (status 0: the hub could not be reached).
 */
export async function enroll({ hubUrl, code, nodeId, label, direct = null, timeoutMs = 15000 }) {
  let res;
  try {
    res = await fetch(`${hubUrl}/api/hub/enroll`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ code, nodeId, ...(label ? { label } : {}), ...(direct ? { mode: 'direct', url: direct.url, hubToken: direct.hubToken } : {}) }),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    return { ok: false, status: 0, error: `cannot reach the hub at ${hubUrl}: ${netError(e)}` };
  }
  if (!res.ok) {
    const msg = await responseError(res);
    const hint = {
      400: 'the hub rejected the request',
      401: 'the code was refused (wrong, expired or already used): ask the hub for a new one',
      409: `the node id "${nodeId}" is already taken on this hub: pick another with --name (the code is still valid)`,
      429: 'too many attempts: wait a minute and retry',
    }[res.status];
    return { ok: false, status: res.status, error: hint ? `${hint} (hub: ${msg})` : `the hub answered ${res.status}: ${msg}` };
  }
  let body;
  try { body = await res.json(); } catch (_) { return { ok: false, status: res.status, error: 'the hub answered with something that is not JSON' }; }
  if (!body || typeof body.token !== 'string' || !body.token) return { ok: false, status: res.status, error: 'the hub answered without a token' };
  return { ok: true, nodeId: String(body.nodeId || nodeId), token: body.token };
}

/**
 * Where the running hooked may answer: the explicit URL alone when given, else HOOKED_NODE_LOCAL_URL
 * / hub.json's localUrl, then localhost, 127.0.0.1 and [::1] on HOOKED_PORT (default 4123).
 */
export function localCandidates({ localUrl = '', fileLocalUrl = '', env = process.env } = {}) {
  const strip = (u) => String(u).trim().replace(/\/+$/, '');
  if (localUrl) return [strip(localUrl)];
  const port = env.HOOKED_PORT || '4123';
  const list = [env.HOOKED_NODE_LOCAL_URL, fileLocalUrl, `http://localhost:${port}`, `http://127.0.0.1:${port}`, `http://[::1]:${port}`]
    .filter(Boolean).map(strip);
  return [...new Set(list)];
}

/**
 * A request to the running hooked's API, tried on each candidate until one answers at all.
 * → { base, res } | { unreachable: reason }.
 */
export async function localRequest(candidates, pathname, { method = 'GET', body, env = process.env, timeoutMs = 3000 } = {}) {
  let last = 'no URL to try';
  for (const base of candidates) {
    const headers = { origin: base };
    if (env.HOOKED_TOKEN) headers.authorization = `Bearer ${env.HOOKED_TOKEN}`;
    if (body !== undefined) headers['content-type'] = 'application/json';
    try {
      const res = await fetch(base + pathname, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs) });
      return { base, res };
    } catch (e) {
      last = `${base}: ${netError(e)}`;
    }
  }
  return { unreachable: last };
}

const isAuthRefusal = (status) => status === 401 || status === 403;

/**
 * Switch the node extension on (`extensions.node`, plus the feature `flags` asked), through the
 * running hooked: GET then POST /api/settings with the FULL `extensions` and `featureFlags`
 * objects (writeSettings merges shallowly: a partial object would reset the
 * other flags). → { applied: true, base } | { unreachable } | { authBlocked } | { failed: reason }.
 */
export async function enableFlagViaApi(candidates, { env = process.env, flags = [] } = {}) {
  const got = await localRequest(candidates, '/api/settings', { env });
  if (got.unreachable) return { unreachable: got.unreachable };
  if (isAuthRefusal(got.res.status)) return { authBlocked: true, base: got.base };
  if (!got.res.ok) return { failed: `GET /api/settings answered ${got.res.status}: ${await responseError(got.res)}` };
  let current;
  try { current = await got.res.json(); } catch (_) { return { failed: 'GET /api/settings did not answer JSON' }; }
  const featureFlags = { ...(current?.featureFlags || {}), ...Object.fromEntries(flags.map((f) => [f, true])) };
  const extensions = { ...(current?.extensions || {}), node: true };
  const posted = await localRequest([got.base], '/api/settings', { method: 'POST', body: { featureFlags, extensions }, env });
  if (posted.unreachable) return { unreachable: posted.unreachable };
  if (isAuthRefusal(posted.res.status)) return { authBlocked: true, base: got.base };
  if (!posted.res.ok) return { failed: `POST /api/settings answered ${posted.res.status}: ${await responseError(posted.res)}` };
  return { applied: true, base: got.base };
}

// The same in settings.json itself (hooked not running, or refusing us): merge `extensions` and
// `featureFlags`, keep every other key. Takes effect at hooked's next start.
export function enableFlagInFile(env = process.env, flags = []) {
  const file = settingsFilePath(env);
  const current = readJsonFile(file) || {};
  const featureFlags = { ...(current.featureFlags && typeof current.featureFlags === 'object' ? current.featureFlags : {}), ...Object.fromEntries(flags.map((f) => [f, true])) };
  const extensions = { ...(current.extensions && typeof current.extensions === 'object' ? current.extensions : {}), node: true };
  writeFileAtomic(file, JSON.stringify({ ...current, featureFlags, extensions }, null, 2) + '\n');
  return file;
}

// The live /api/node/info, or { unreachable } / { status } when it cannot be read.
export async function readNodeInfo(candidates, { env = process.env } = {}) {
  const r = await localRequest(candidates, '/api/node/info', { env });
  if (r.unreachable) return { unreachable: r.unreachable };
  if (!r.res.ok) return { status: r.res.status, base: r.base };
  try { return { info: await r.res.json(), base: r.base }; } catch (_) { return { status: r.res.status, base: r.base }; }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ─── direct mode ───────────────────────────────────────────────────────────────────────────

// Why a direct node URL (this node as the hub will call it) is refused, or null: https, or plain
// http on a loopback host (the hub's token travels over it). Same rule as the hub's.
export function directUrlProblem(raw) {
  let u;
  try { u = new URL(String(raw)); } catch (_) { return `--direct "${raw}" is not a URL`; }
  if (u.username || u.password || u.search || u.hash) return '--direct takes a plain URL (no credentials, query or fragment)';
  if (u.protocol === 'https:') return null;
  if (u.protocol === 'http:' && isLoopbackHost(u.hostname)) return null;
  if (u.protocol === 'http:') return `--direct ${u.origin} is plain http: the hub's token would travel in clear (use https, or a loopback host)`;
  return `--direct ${u.origin}: only https (or http on loopback) is supported`;
}

// This hooked's auth mode as settings.json says ('off' when unset or unreadable).
export function localAuthMode(env = process.env) {
  let s;
  try { s = readJsonFile(settingsFilePath(env)); } catch (_) { s = null; }
  return s && (s.auth === 'tokens' || s.auth === 'login') ? s.auth : 'off';
}

export const newHubToken = () => 'hkh_' + crypto.randomBytes(32).toString('base64url');
export const sha256Hex = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');

// Poll /api/node/info until the tunnel is connected or refused (direct mode: active), or the time is up.
export async function waitForTunnel(base, { env = process.env, timeoutMs = 20000, intervalMs = 1000 } = {}) {
  const until = Date.now() + timeoutMs;
  let last = null;
  for (;;) {
    last = await readNodeInfo([base], { env });
    const st = last.info?.hub?.status;
    if (st === 'connected' || st === 'refused' || st === 'direct') return last;
    if (Date.now() >= until) return last;
    await sleep(intervalMs);
  }
}

const JOIN_USAGE = 'usage: mise run hub-join <hubUrl> --code XXXX-XXXX [--name <node-id>] [--label <text>] [--local-url <url>] [--direct <this-node-url>] [--allow launch,terminal,runCommand,bypassPermissions] [--drive] [--force]';

// --allow's value: the hub.json allow keys to turn on. → { allow } | { error }.
export function parseAllow(raw) {
  const allow = { ...ALLOW_OFF };
  if (raw === undefined) return { allow };
  for (const k of String(raw).split(',').map((x) => x.trim()).filter(Boolean)) {
    if (!(k in allow)) return { error: `--allow: "${k}" is not one of ${Object.keys(ALLOW_OFF).join(', ')}` };
    allow[k] = true;
  }
  return { allow };
}

/** `mise run hub-join`. → exit code. */
export async function runJoin(argv, { env = process.env, out = console.log, err = console.error, hostname = os.hostname(), pollTimeoutMs = 20000, pollIntervalMs = 1000 } = {}) {
  let args;
  try {
    args = parseArgs(argv, { code: 'string', name: 'string', label: 'string', 'local-url': 'string', direct: 'string', allow: 'string', drive: 'boolean', force: 'boolean' });
  } catch (e) { err(`hub-join: ${e.message}`); err(JOIN_USAGE); return 2; }
  const { positional, flags } = args;
  if (flags.help) { out(JOIN_USAGE); return 0; }
  if (positional.length !== 1) { err(`hub-join: ${positional.length ? 'one hub URL only' : 'missing the hub URL'}`); err(JOIN_USAGE); return 2; }
  const code = String(flags.code || '').trim();
  if (!code) { err('hub-join: missing --code (the enrollment code shown on the hub\'s Machines page)'); err(JOIN_USAGE); return 2; }
  const hubUrl = normalizeHubUrl(positional[0]);
  const problem = hubUrlProblem(hubUrl, { cluster: env.HOOKED_HUB_CLUSTER_HTTP === '1' });
  if (problem) { err(`hub-join: ${problem}`); return 2; }
  const allowed = parseAllow(flags.allow);
  if (allowed.error) { err(`hub-join: ${allowed.error}`); return 2; }
  const flagsOn = flags.drive ? ['multiMachineDrive'] : [];
  const nodeId = String(flags.name || hostname || '').trim().toLowerCase();
  if (!NODE_ID_RE.test(nodeId)) { err(`hub-join: node id "${nodeId}" is invalid (lowercase letters, digits, ".", "_", "-"; set one with --name)`); return 2; }

  const hubFile = hubFilePath(env);
  let existing;
  try { existing = readJsonFile(hubFile); } catch (e) { if (!flags.force) { err(`hub-join: ${e.message} (use --force to replace it)`); return 1; } }
  if (existing && normalizeHubUrl(existing.hubUrl) && normalizeHubUrl(existing.hubUrl) !== hubUrl && !flags.force) {
    err(`hub-join: this machine is already enrolled with ${normalizeHubUrl(existing.hubUrl)} (node "${existing.nodeId || '?'}").`);
    err('Run `mise run hub-leave` first, or pass --force to replace it.');
    return 1;
  }

  // ── direct mode ── checked before the code is spent.
  let direct = null;
  if (flags.direct !== undefined) {
    const url = String(flags.direct).trim().replace(/\/+$/, '');
    const bad = directUrlProblem(url);
    if (bad) { err(`hub-join: ${bad}`); return 2; }
    const mode = localAuthMode(env);
    if (mode === 'off') {
      err('hub-join: refusing --direct while this hooked\'s authentication is off: the hub would call an API anyone can call.');
      err('Turn it on first (Settings → Access, auth "tokens" or "login"; create a device token before switching to "tokens"), then rerun.');
      err('Or enroll without --direct: the tunnel (the default) needs no inbound access to this machine.');
      return 1;
    }
    direct = { url, hubToken: newHubToken() };
  }

  out(`Enrolling "${nodeId}" with ${hubUrl}${direct ? ` in direct mode (the hub will call ${direct.url})` : ''}…`);
  const r = await enroll({ hubUrl, code, nodeId, label: flags.label || undefined, direct });
  if (!r.ok) { err(`hub-join: ${r.error}`); return 1; }

  const tokenFile = tokenFilePath(env);
  const hub = direct
    ? { nodeId: r.nodeId, hubUrl, tokenFile, mode: 'direct', tunnel: false, url: direct.url, hubTokenHash: sha256Hex(direct.hubToken), allow: allowed.allow }
    : { nodeId: r.nodeId, hubUrl, tokenFile, tunnel: true, allow: allowed.allow };
  if (flags['local-url']) hub.localUrl = String(flags['local-url']).trim().replace(/\/+$/, '');
  try {
    writeFileAtomic(tokenFile, r.token + '\n');
    writeFileAtomic(hubFile, JSON.stringify(hub, null, 2) + '\n');
  } catch (e) { err(`hub-join: enrolled, but writing the config failed: ${e.message}`); return 1; }
  out(`Enrolled as "${r.nodeId}". Wrote ${hubFile} and ${tokenFile}.`);

  const candidates = localCandidates({ localUrl: flags['local-url'], env });
  const flag = await enableFlagViaApi(candidates, { env, flags: flagsOn });
  if (!flag.applied) {
    let file;
    try { file = enableFlagInFile(env, flagsOn); } catch (e) { err(`hub-join: could not switch the node extension on: ${e.message}`); return 1; }
    if (flag.authBlocked) {
      out(`hooked at ${flag.base} refused the settings call (auth is on). The node extension is switched on in ${file}:`);
      out('rerun with HOOKED_TOKEN=<device token> to apply it live, or restart hooked (`mise run service-restart`).');
    } else {
      out(`hooked is not reachable (${flag.unreachable || flag.failed}). The node extension is switched on in ${file}:`);
      out('restart hooked (`mise run service-restart`) to connect to the hub.');
    }
    return 0;
  }
  out(`Node extension on (${flag.base}). ${direct ? 'Waiting for direct mode…' : 'Waiting for the tunnel…'}`);
  const last = await waitForTunnel(flag.base, { env, timeoutMs: pollTimeoutMs, intervalMs: pollIntervalMs });
  const st = last.info?.hub?.status;
  if (st === 'direct') out(`Direct mode active: ${hubUrl} calls this node at ${direct?.url || '(its URL)'}. Check the hub's Machines page for its status.`);
  else if (st === 'connected') out(`Tunnel connected to ${hubUrl}.`);
  else if (last.status === 404) out('The node extension is off on this hooked (Settings → Extensions): switch it on to connect.');
  else out(`Tunnel not connected yet (status: ${st || 'unknown'}). Check \`mise run hub-status\` and hooked's logs.`);
  return 0;
}

/** `mise run hub-status`. → 0 when the tunnel is connected, else 1. */
export async function runStatus(argv, { env = process.env, out = console.log, err = console.error } = {}) {
  let args;
  try { args = parseArgs(argv, { 'local-url': 'string' }); } catch (e) { err(`hub-status: ${e.message}`); return 2; }
  if (args.flags.help) { out('usage: mise run hub-status [--local-url <url>]'); return 0; }
  const hubFile = hubFilePath(env);
  let hub;
  try { hub = readJsonFile(hubFile); } catch (e) { err(`hub-status: ${e.message}`); return 1; }
  if (!hub) {
    out(`Not enrolled: no ${hubFile}. Join a hub with \`mise run hub-join <hubUrl> --code XXXX-XXXX\`.`);
  } else {
    const tokenFile = expandHome(hub.tokenFile || '');
    const tokenState = tokenFile ? (fs.existsSync(tokenFile) ? `${tokenFile} (present)` : `${tokenFile} (MISSING)`) : (hub.token ? 'inline in hub.json' : 'none (MISSING)');
    const allowed = Object.entries(hub.allow || {}).filter(([, v]) => v === true).map(([k]) => k);
    out(`Hub:     ${hub.hubUrl || '(none)'}`);
    out(`Node id: ${hub.nodeId || '(hostname)'}`);
    out(`Token:   ${tokenState}`);
    out(`Allow:   ${allowed.length ? allowed.join(', ') : 'nothing (read-only)'}`);
    if (hub.mode === 'direct' || hub.tunnel === false) out(`Mode:    direct (the hub calls ${hub.url || 'this node'})`);
  }
  const live = await readNodeInfo(localCandidates({ localUrl: args.flags['local-url'], fileLocalUrl: hub?.localUrl, env }), { env });
  if (live.unreachable) { out('hooked:  not running (or not reachable)'); return 1; }
  if (!live.info) {
    out(live.status === 404 ? `hooked:  running at ${live.base}, node extension off (Settings → Extensions)` : `hooked:  ${live.base} answered ${live.status} to /api/node/info${isAuthRefusal(live.status) ? ' (auth on: set HOOKED_TOKEN)' : ''}`);
    return 1;
  }
  const h = live.info.hub;
  if (!h) { out(`Tunnel:  idle${hub ? ` (hooked at ${live.base} has no usable hub config; see its logs)` : ''}`); return 1; }
  if (h.status === 'direct') {
    out(`Direct:  active${h.lastContact ? ` (the hub last called ${new Date(h.lastContact).toISOString()})` : ' (the hub has not called yet)'}`);
    return 0;
  }
  out(`Tunnel:  ${h.status}${h.lastContact ? ` (last contact ${new Date(h.lastContact).toISOString()})` : ''}`);
  return h.status === 'connected' ? 0 : 1;
}

/** `mise run hub-leave`. → exit code. */
export async function runLeave(argv, { env = process.env, out = console.log, err = console.error } = {}) {
  let args;
  try { args = parseArgs(argv, { 'local-url': 'string' }); } catch (e) { err(`hub-leave: ${e.message}`); return 2; }
  if (args.flags.help) { out('usage: mise run hub-leave [--local-url <url>]'); return 0; }
  const hubFile = hubFilePath(env);
  const ownToken = tokenFilePath(env);
  let hub;
  try { hub = readJsonFile(hubFile); } catch (e) { err(`hub-leave: ${e.message}`); return 1; }
  if (!hub) {
    if (fs.existsSync(ownToken)) fs.rmSync(ownToken, { force: true });
    out(`Not enrolled: no ${hubFile}. Nothing to do.`);
    return 0;
  }
  const hubUrl = normalizeHubUrl(hub.hubUrl);
  const tokenFile = expandHome(hub.tokenFile || '');
  let token = typeof hub.token === 'string' ? hub.token.trim() : '';
  if (tokenFile) { try { token = fs.readFileSync(tokenFile, 'utf8').trim(); } catch (_) { token = ''; } }

  const revokeHint = `the hub must revoke "${hub.nodeId || '?'}" itself (its Machines page)`;
  if (!hubUrl || !token) {
    out(`No ${hubUrl ? 'token' : 'hub URL'} to sign out with: ${revokeHint}.`);
  } else {
    try {
      const res = await fetch(`${hubUrl}/api/hub/tunnel/leave`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'x-hooked-node': String(hub.nodeId || ''), 'content-type': 'application/json' },
        body: '{}',
        signal: AbortSignal.timeout(10000),
      });
      if (res.ok) out(`${hubUrl} revoked "${hub.nodeId}".`);
      else out(`Warning: ${hubUrl} answered ${res.status} (${await responseError(res)}): ${revokeHint}.`);
    } catch (e) {
      out(`Warning: cannot reach ${hubUrl} (${netError(e)}): ${revokeHint}.`);
    }
  }

  fs.rmSync(hubFile, { force: true });
  const removed = [hubFile];
  if (!tokenFile || path.resolve(tokenFile) === path.resolve(ownToken)) { fs.rmSync(ownToken, { force: true }); removed.push(ownToken); }
  else { if (fs.existsSync(ownToken)) { fs.rmSync(ownToken, { force: true }); removed.push(ownToken); } out(`Left ${tokenFile} in place (not written by hub-join).`); }
  out(`Removed ${removed.join(' and ')}.`);

  // An empty settings patch changes nothing but makes the running node re-read hub.json: gone → disconnect.
  const r = await localRequest(localCandidates({ localUrl: args.flags['local-url'], fileLocalUrl: hub.localUrl, env }), '/api/settings', { method: 'POST', body: {}, env });
  if (r.unreachable) out('hooked is not running: nothing to disconnect.');
  else if (r.res.ok) out(`hooked at ${r.base} dropped the tunnel.`);
  else out(`hooked at ${r.base} answered ${r.res.status}${isAuthRefusal(r.res.status) ? ' (auth on: rerun with HOOKED_TOKEN set)' : ''}; restart it (\`mise run service-restart\`) to drop the tunnel.`);
  return 0;
}
