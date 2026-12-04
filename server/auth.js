/*
 * Authentication of hooked's HTTP API (settings → `auth`).
 *
 *   'off'    no authentication (the historical behaviour, and the default);
 *   'tokens' every /api/* request carries `Authorization: Bearer <token>`;
 *   'login'  the browser signs in with a password and gets a session cookie; bearer tokens are
 *            accepted as well (apps, the MCP server, scripts).
 *
 * Secrets live in `auth.json` (HOOKED_DIR, mode 0600): the password as a scrypt hash, device
 * tokens and browser sessions as sha256 hashes. A database leak gives no usable credential.
 *
 * There is NO loopback exemption once auth is on: behind a reverse proxy on the same host every
 * request looks local. hooked's own MCP server (spawned for driven sessions) authenticates with
 * an in-memory internal token handed over as HOOKED_TOKEN (cf. internalToken, hookedMcpServer).
 *
 * Other modules plug their own credentials in with registerTokenVerifier(name, fn): `fn(token,
 * event)` returns a principal or null. Principal: { kind: 'user'|'device'|'node'|'hub', id, scopes,
 * check? }. `check(method, pathname)`, when present, is the principal's own rule: guardDecision
 * refuses with the `{ status, error }` it returns (a direct-mode hub calling a node, for one).
 *
 * The request guard is a pure function (guardDecision), wired in src/hooks.server.js.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { HOOKED_DIR } from './config.js';
import { SETTINGS_FILE, AUTH_MODES, readSettings } from './settings.js';
import { createAttemptLimiter } from './oneTimeCodes.js';
import { proxyPrincipal } from './proxyAuth.js';

const scrypt = promisify(scryptCb);

const AUTH_FILE = path.join(HOOKED_DIR, 'auth.json');
const SESSION_COOKIE = 'hooked_session';
// A browser stays signed in for 30 days (fixed, not sliding: no write on every request).
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
const MAX_SESSIONS = 50;
const MAX_TOKENS = 100;
const TOKEN_SCOPES = ['read', 'drive'];
// The owner (password holder): everything, including managing credentials.
const USER_SCOPES = ['read', 'drive', 'admin'];
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 64 };
const MIN_PASSWORD = 8;
// Failed password attempts: at most LOGIN_MAX_FAILURES per IP per LOGIN_WINDOW_MS.
const LOGIN_WINDOW_MS = 15 * 60 * 1000;
const LOGIN_MAX_FAILURES = 10;
// lastUsedAt is written back at most once a minute per token.
const LAST_USED_WRITE_MS = 60 * 1000;

// Process-wide state, pinned on globalThis like the other registries: a Vite re-execution of this
// module (npm run live) must not drop the verifiers other modules registered or the rate limiter.
const G = (globalThis[Symbol.for('hooked.auth')] ??= {
  cache: null,          // { mtimeMs, data } — auth.json, reloaded when its mtime changes
  settings: null,       // { mtimeMs, mode } — settings.json's `auth`, same rule
  verifiers: new Map(), // name → fn(token, event) → principal | null
  internal: null,       // the internal token (clear), minted once per process
});

const sha256 = (s) => createHash('sha256').update(String(s)).digest('hex');
const now = () => Date.now();

// ─── auth.json ─────────────────────────────────────────────────────────────────────────────

const emptyStore = () => ({ version: 1, password: null, tokens: [], sessions: [] });

function normalizeStore(raw) {
  const o = raw && typeof raw === 'object' ? raw : {};
  const pw = o.password && typeof o.password === 'object' && typeof o.password.hash === 'string' && typeof o.password.salt === 'string'
    ? o.password : null;
  const tokens = (Array.isArray(o.tokens) ? o.tokens : [])
    .filter((t) => t && typeof t.id === 'string' && typeof t.hash === 'string')
    .map((t) => ({
      id: t.id,
      name: typeof t.name === 'string' ? t.name : '',
      kind: 'device',
      scopes: (Array.isArray(t.scopes) ? t.scopes : []).filter((s) => TOKEN_SCOPES.includes(s)),
      createdAt: Number(t.createdAt) || 0,
      lastUsedAt: Number(t.lastUsedAt) || null,
      hash: t.hash,
    }));
  const sessions = (Array.isArray(o.sessions) ? o.sessions : [])
    .filter((s) => s && typeof s.hash === 'string' && Number(s.expiresAt) > now());
  return { version: 1, password: pw, tokens, sessions };
}

function loadStore() {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(AUTH_FILE).mtimeMs; } catch (_) { G.cache = { mtimeMs: 0, data: emptyStore() }; return G.cache.data; }
  if (G.cache && G.cache.mtimeMs === mtimeMs) return G.cache.data;
  let data;
  try { data = normalizeStore(JSON.parse(fs.readFileSync(AUTH_FILE, 'utf8'))); } catch (_) { data = emptyStore(); }
  G.cache = { mtimeMs, data };
  return data;
}

function saveStore(data) {
  fs.mkdirSync(HOOKED_DIR, { recursive: true });
  const tmp = AUTH_FILE + '.' + process.pid + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600); // the mode above only counts when the file is created
  fs.renameSync(tmp, AUTH_FILE);
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(AUTH_FILE).mtimeMs; } catch (_) {}
  G.cache = { mtimeMs, data };
}

// ─── mode ──────────────────────────────────────────────────────────────────────────────────

const sanitizeAuthMode = (v) => (AUTH_MODES.includes(v) ? v : 'off');

// What the guard needs from settings.json, read again only when the file changed (the guard asks
// on every request, and the dashboard polls a lot).
function guardSettings() {
  let mtimeMs = 0;
  try { mtimeMs = fs.statSync(SETTINGS_FILE).mtimeMs; } catch (_) {}
  if (!G.settings || G.settings.mtimeMs !== mtimeMs) {
    const s = readSettings();
    G.settings = { mtimeMs, mode: sanitizeAuthMode(s.auth), proxyAuth: s.featureFlags?.proxyAuth === true };
  }
  return G.settings;
}

// `settings` given: its mode. Otherwise the current one.
function authMode(settings) {
  if (settings) return sanitizeAuthMode(settings.auth);
  return guardSettings().mode;
}

// The proxyAuth feature flag: server/proxyAuth.js only counts while it is on, whatever the
// environment says (HOOKED_PROXY_AUTH_* configure it, the flag switches it on).
function proxyAuthOn(settings) {
  if (settings) return settings.featureFlags?.proxyAuth === true;
  return guardSettings().proxyAuth;
}

const authRequired = (settings) => authMode(settings) !== 'off';

// ─── password ──────────────────────────────────────────────────────────────────────────────

async function hashPassword(password) {
  const salt = randomBytes(16);
  const key = await scrypt(String(password), salt, SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p });
  return { algo: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: salt.toString('base64'), hash: key.toString('base64') };
}

async function checkPasswordHash(password, rec) {
  if (!rec || rec.algo !== 'scrypt' || typeof password !== 'string') return false;
  try {
    const expected = Buffer.from(rec.hash, 'base64');
    const key = await scrypt(password, Buffer.from(rec.salt, 'base64'), expected.length, { N: rec.N, r: rec.r, p: rec.p, maxmem: 256 * 1024 * 1024 });
    return key.length === expected.length && timingSafeEqual(key, expected);
  } catch (_) {
    return false;
  }
}

const hasPassword = () => !!loadStore().password;

// Validation error for a new password, or null.
function passwordProblem(password) {
  if (typeof password !== 'string' || password.length < MIN_PASSWORD) return `the password needs at least ${MIN_PASSWORD} characters`;
  if (password.length > 1024) return 'the password is too long';
  return null;
}

// Sets (or replaces) the password. Every browser session is signed out: whoever knew the old
// password must not stay in.
async function setPassword(password) {
  const problem = passwordProblem(password);
  if (problem) throw new Error(problem);
  const rec = await hashPassword(password);
  const data = loadStore();
  saveStore({ ...data, password: rec, sessions: [] });
}

async function verifyPassword(password) {
  return checkPasswordHash(password, loadStore().password);
}

// ─── browser sessions ──────────────────────────────────────────────────────────────────────
// Persisted (hashed) in auth.json rather than kept in memory: hooked restarts on every deploy
// (`mise run deploy`), and an in-memory store would sign every browser and phone out each time.

function createSession({ ua = '' } = {}) {
  const id = randomBytes(32).toString('base64url');
  const data = loadStore();
  const t = now();
  const sessions = [...data.sessions.filter((s) => s.expiresAt > t), {
    hash: sha256(id), createdAt: t, expiresAt: t + SESSION_TTL_MS, ua: String(ua).slice(0, 200),
  }].slice(-MAX_SESSIONS);
  saveStore({ ...data, sessions });
  return { id, maxAge: Math.floor(SESSION_TTL_MS / 1000) };
}

function destroySession(id) {
  if (!id) return false;
  const data = loadStore();
  const h = sha256(id);
  const sessions = data.sessions.filter((s) => s.hash !== h);
  if (sessions.length === data.sessions.length) return false;
  saveStore({ ...data, sessions });
  return true;
}

function sessionPrincipal(id) {
  if (!id) return null;
  const h = sha256(id);
  const s = loadStore().sessions.find((x) => x.hash === h);
  if (!s || s.expiresAt <= now()) return null;
  return { kind: 'user', id: 'owner', scopes: [...USER_SCOPES], via: 'cookie' };
}

// Is the request HTTPS, directly or through a TLS-terminating proxy?
function requestIsHttps(event) {
  if (event?.url?.protocol === 'https:') return true;
  const xf = event?.request?.headers?.get('x-forwarded-proto') || '';
  return xf.split(',')[0].trim().toLowerCase() === 'https';
}

function sessionCookie(id, maxAge, secure) {
  return `${SESSION_COOKIE}=${id}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAge}` + (secure ? '; Secure' : '');
}
const clearSessionCookie = (secure) => sessionCookie('', 0, secure);

function readCookie(header, name) {
  for (const part of String(header || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

// ─── device tokens ─────────────────────────────────────────────────────────────────────────

const publicToken = ({ hash, ...t }) => t;

// Creates a device token. The clear token is returned ONCE; only its hash is stored.
function createDeviceToken({ name, scopes } = {}) {
  const data = loadStore();
  if (data.tokens.length >= MAX_TOKENS) throw new Error('too many tokens, revoke some first');
  const sc = [...new Set((Array.isArray(scopes) ? scopes : ['read']).filter((s) => TOKEN_SCOPES.includes(s)))];
  if (sc.includes('drive') && !sc.includes('read')) sc.unshift('read');
  if (!sc.length) sc.push('read');
  const token = 'hkd_' + randomBytes(32).toString('base64url');
  const rec = {
    id: randomBytes(8).toString('hex'),
    name: (typeof name === 'string' && name.trim() ? name.trim() : 'device').slice(0, 80),
    kind: 'device',
    scopes: sc,
    createdAt: now(),
    lastUsedAt: null,
    hash: sha256(token),
  };
  saveStore({ ...data, tokens: [...data.tokens, rec] });
  return { token, ...publicToken(rec) };
}

const listDeviceTokens = () => loadStore().tokens.map(publicToken);

function revokeDeviceToken(id) {
  const data = loadStore();
  const tokens = data.tokens.filter((t) => t.id !== id);
  if (tokens.length === data.tokens.length) return false;
  saveStore({ ...data, tokens });
  return true;
}

function verifyDeviceToken(token) {
  if (typeof token !== 'string' || !token) return null;
  const data = loadStore();
  const h = sha256(token);
  const t = data.tokens.find((x) => x.hash === h);
  if (!t) return null;
  const n = now();
  if (!t.lastUsedAt || n - t.lastUsedAt > LAST_USED_WRITE_MS) {
    t.lastUsedAt = n;
    try { saveStore(data); } catch (_) { /* bookkeeping only */ }
  }
  return { kind: 'device', id: t.id, name: t.name, scopes: [...t.scopes] };
}

// The token hooked hands its own MCP server (HOOKED_TOKEN). In memory only, one per process: the
// MCP servers that carry it are children of sessions that die with this process anyway, so
// nothing on disk to leak, list or clean up.
function internalToken() {
  return (G.internal ??= 'hki_' + randomBytes(32).toString('base64url'));
}

function verifyInternalToken(token) {
  if (!G.internal || typeof token !== 'string') return null;
  const a = Buffer.from(token), b = Buffer.from(G.internal);
  if (a.length !== b.length || !timingSafeEqual(a, b)) return null;
  return { kind: 'device', id: 'internal', name: 'hooked MCP server', scopes: ['read', 'drive'] };
}

// ─── pluggable verifiers ───────────────────────────────────────────────────────────────────

function registerTokenVerifier(name, fn) {
  if (typeof name !== 'string' || !name) throw new Error('verifier name required');
  if (typeof fn !== 'function') throw new Error('verifier must be a function');
  G.verifiers.set(name, fn);
}

const unregisterTokenVerifier = (name) => G.verifiers.delete(name);

const KINDS = ['user', 'device', 'node', 'hub'];
function validPrincipal(p) {
  return p && typeof p === 'object' && KINDS.includes(p.kind) && p.id != null && Array.isArray(p.scopes);
}

async function verifyBearer(token, event) {
  const own = verifyInternalToken(token) || verifyDeviceToken(token);
  if (own) return own;
  for (const fn of G.verifiers.values()) {
    try {
      const p = await fn(token, event);
      if (validPrincipal(p)) return { ...p, scopes: [...p.scopes] };
    } catch (_) { /* a broken verifier denies, it never lets in */ }
  }
  return null;
}

// ─── request authentication ────────────────────────────────────────────────────────────────

function bearerOf(headers) {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(headers?.get('authorization') || '');
  return m ? m[1] : null;
}

// The principal behind a request, or null. A bearer token wins over the rest; the reverse proxy's
// signed identity (server/proxyAuth.js, behind the proxyAuth feature flag) and then the cookie only
// count in 'login' mode (in 'tokens' mode the API takes tokens and nothing else).
async function authenticate(event, mode = authMode()) {
  const headers = event?.request?.headers;
  const token = bearerOf(headers);
  if (token) {
    const p = await verifyBearer(token, event);
    return p ? { ...p, via: 'bearer' } : null;
  }
  if (mode === 'login' || mode === 'off') {
    const proxied = proxyAuthOn() ? proxyPrincipal(headers) : null;
    if (proxied) return proxied;
    const sid = readCookie(headers?.get('cookie'), SESSION_COOKIE);
    if (sid) return sessionPrincipal(sid);
  }
  return null;
}

const hasScope = (p, scope) => !!p && Array.isArray(p.scopes) && (p.scopes.includes(scope) || p.scopes.includes('admin'));

function isLoopback(addr) {
  const a = String(addr || '').replace(/^::ffff:/, '');
  return a === '::1' || a === 'localhost' || /^127\./.test(a);
}

function hostOf(value) {
  try { return new URL(value).host.toLowerCase(); } catch (_) { return null; }
}

// CSRF check for a cookie-authenticated write: its Origin (or else Referer) must name the host the
// request was sent to. The scheme is not compared: a TLS-terminating proxy talks plain HTTP to us.
function originMatches({ origin, referer, host, forwardedHost }) {
  const from = origin && origin !== 'null' ? hostOf(origin) : (referer ? hostOf(referer) : null);
  if (!from) return false;
  const targets = [host, ...(String(forwardedHost || '').split(','))].map((h) => String(h || '').trim().toLowerCase()).filter(Boolean);
  return targets.includes(from);
}

// Paths that never need a principal: the login page and its endpoint, the pairing-code exchange
// (server/pairing.js) and the hub's node enrolment (extensions/hub/api.js), where the one-time code is
// the credential, and static files.
const EXEMPT_PATHS = new Set(['/login', '/api/auth/login', '/api/auth/pair', '/api/hub/enroll', '/favicon.ico', '/manifest.webmanifest', '/service-worker.js', '/robots.txt']);
const EXEMPT_PREFIXES = ['/_app/', '/fonts/', '/icon'];
const isExemptPath = (p) => EXEMPT_PATHS.has(p) || EXEMPT_PREFIXES.some((x) => p.startsWith(x));
// `/api%2F…` cannot reach a route, but it is guarded as API anyway: fail closed.
const isApiPath = (p) => p === '/api' || p.startsWith('/api/') || p.startsWith('/api%');

// The path SvelteKit routes on: `event.url.pathname` keeps percent-escapes (`/%61pi/launch`) while
// the router decodes them (kit's decode_pathname), so every decision about a request must be made
// on this decoded path, never on the raw one. null when the path cannot be decoded (refuse it).
function routedPath(pathname) {
  try { return String(pathname).split('%25').map(decodeURI).join('%25'); } catch (_) { return null; }
}
const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// A hub's per-machine API (`/n/<node>/api/…`, server/machineProxy.js) is guarded as the API it
// proxies: its own rules (a read-only token, a node's credentials) apply to what lies behind it.
// Anything else under /n/ is guarded as itself (a page, so the login redirect applies).
const guardPath = (p) => (p.startsWith('/n/') ? (/^\/n\/[^/]+(\/api(?:\/.*)?)$/.exec(p)?.[1] ?? p) : p);

/**
 * What to do with a request. Pure.
 *   { allow: true }
 *   { allow: false, status: 401|403, error }        (API)
 *   { allow: false, status: 303, redirect }        (page, login mode)
 */
function guardDecision({ mode, method = 'GET', pathname = '/', search = '', principal = null, origin = null, referer = null, host = null, forwardedHost = null }) {
  // ── principal check hook ── A principal that carries its own rule is held to it whatever the
  // mode, before anything else (extensions/node/server/direct.js: what a direct-mode hub may ask).
  if (principal && typeof principal.check === 'function') {
    let r;
    try { r = principal.check(String(method).toUpperCase(), pathname); } catch (_) { r = { status: 403, error: 'refused' }; }
    if (r) return { allow: false, status: Number(r.status) || 403, error: String(r.error || 'refused') };
  }
  if (mode !== 'tokens' && mode !== 'login') return { allow: true };
  if (isExemptPath(pathname)) return { allow: true };
  if (!isApiPath(pathname)) {
    // Pages are the SPA shell: in 'tokens' mode there is no browser login, the data is what's guarded.
    if (mode === 'login' && !principal) {
      const next = pathname === '/' && !search ? '' : '?next=' + encodeURIComponent(pathname + search);
      return { allow: false, status: 303, redirect: '/login' + next };
    }
    return { allow: true };
  }
  if (!principal) return { allow: false, status: 401, error: 'authentication required' };
  // A node's credentials open its tunnel to the hub (channel, responses, chunks, probe) and
  // nothing else; the tunnel handlers check the token and X-Hooked-Node themselves.
  // With the owner's cross-node grant (scope 'cross-node', extensions/hub/server/nodes.js), it may
  // also list the machines and call one through the hub (/api/hub/cross/…), and nothing more.
  if (principal.kind === 'node') {
    if (pathname === '/api/hub/tunnel' || pathname.startsWith('/api/hub/tunnel/')) return { allow: true };
    const crossNode = principal.scopes.includes('cross-node')
      && ((pathname === '/api/hub/nodes' && SAFE_METHODS.has(String(method).toUpperCase())) || pathname.startsWith('/api/hub/cross/'));
    return crossNode ? { allow: true } : { allow: false, status: 403, error: 'node credentials only open the tunnel' };
  }
  if (!SAFE_METHODS.has(String(method).toUpperCase())) {
    // The browser sends both on its own, so a cross-site page could ride on them: same-origin only.
    if ((principal.via === 'cookie' || principal.via === 'proxy') && !originMatches({ origin, referer, host, forwardedHost })) {
      return { allow: false, status: 403, error: 'cross-origin request refused' };
    }
    if (!hasScope(principal, 'drive')) return { allow: false, status: 403, error: 'this token is read-only' };
  }
  return { allow: true };
}

// May this request manage credentials (device tokens)? With auth on: the signed-in owner only.
// With auth off: the owner, or a loopback caller, so tokens can be prepared before switching on.
function canManageCredentials({ mode, principal, clientAddress }) {
  if (principal && principal.kind === 'user') return true;
  return mode === 'off' && isLoopback(clientAddress);
}

// The caller's address as SvelteKit sees it (adapter-node honours ADDRESS_HEADER), or ''.
function clientAddressOf(event) {
  try { return event.getClientAddress(); } catch (_) { return ''; }
}

const isProxied = (event) => {
  const h = event?.request?.headers;
  return !!(h && (h.get('x-forwarded-for') || h.get('x-real-ip') || h.get('forwarded')));
};

// May this request change the auth mode or set the first password? With auth off, anyone who reaches
// the API (it is open anyway). With auth on: the signed-in owner, or one of the owner's device tokens
// (drive) used from this machine directly, with no proxy in between (the way to manage a headless
// 'tokens' hooked). Never hooked's internal token, which every driven session holds, nor a machine of
// the fleet (node / hub principals).
function canChangeAuth({ mode, principal, event }) {
  if (mode === 'off') return true;
  if (principal?.kind === 'user') return true;
  if (principal?.kind !== 'device' || principal.id === 'internal' || !hasScope(principal, 'drive')) return false;
  return isLoopback(clientAddressOf(event)) && !isProxied(event);
}

// The proxies whose X-Forwarded-For is believed: loopback (a reverse proxy on this host), plus
// HOOKED_TRUSTED_PROXIES, a comma list of addresses or CIDR ranges (the Helm chart sets the cluster's
// private ranges when its ingress is on: there the peer is always the ingress pod).
function parseIp(raw) {
  const a = String(raw || '').trim().replace(/^\[|\]$/g, '').replace(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/, '$1');
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (v4) {
    const parts = v4.slice(1).map(Number);
    if (parts.some((n) => n > 255)) return null;
    return { bits: 32, value: parts.reduce((acc, n) => (acc << 8n) | BigInt(n), 0n) };
  }
  if (!a.includes(':') || !/^[0-9a-f:]+$/i.test(a)) return null;
  const [head, tail = ''] = a.split('::');
  const h = head ? head.split(':') : [];
  const t = a.includes('::') && tail ? tail.split(':') : [];
  if (!a.includes('::') && h.length !== 8) return null;
  const groups = [...h, ...Array(8 - h.length - t.length).fill('0'), ...t];
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/i.test(g))) return null;
  return { bits: 128, value: groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g, 16)), 0n) };
}

function inRange(addr, range) {
  const [base, len] = String(range).trim().split('/');
  const ip = parseIp(addr);
  const net = parseIp(base);
  if (!ip || !net || ip.bits !== net.bits) return false;
  const n = len === undefined ? net.bits : Number(len);
  if (!Number.isInteger(n) || n < 0 || n > net.bits) return false;
  const shift = BigInt(net.bits - n);
  return (ip.value >> shift) === (net.value >> shift);
}

function trustedProxy(addr, env = process.env) {
  if (isLoopback(addr)) return true;
  return String(env.HOOKED_TRUSTED_PROXIES || '').split(',').map((x) => x.trim()).filter(Boolean).some((r) => inRange(addr, r));
}

// What a failed attempt (password, pairing code, enrolment code) is counted against: the caller's
// address, or, behind a trusted proxy, the client it forwards for: the LAST X-Forwarded-For entry,
// the one that proxy wrote (earlier entries come from the client). Otherwise every client behind the
// proxy shares one counter and anyone can lock the owner out. X-Real-IP is not read: a proxy that
// does not overwrite it (Caddy's default) would let a client pick a fresh key on every attempt.
function rateKeyOf(event, env = process.env) {
  const peer = clientAddressOf(event);
  if (!trustedProxy(peer, env)) return peer;
  const fwd = (event.request.headers.get('x-forwarded-for') || '').split(',').map((x) => x.trim()).filter(Boolean).at(-1) || '';
  return fwd ? `fwd:${fwd}` : peer;
}

// ─── what the guard learnt about a request ────────────────────────────────────────────────
// An extension's route gets the Request only (server/extensions.js: `handler(request, ctx)`), not
// SvelteKit's event. The guard (src/hooks.server.js) records here who sent it, from where, and the
// origin it used, so an extension asks the core (ctx.principalOf…) instead of re-authenticating.
// Keyed by the Request object itself: gone with it.
const REQUESTS = (globalThis[Symbol.for('hooked.auth.requests')] ??= new WeakMap());

function rememberRequest(event, principal) {
  try {
    REQUESTS.set(event.request, { principal, clientAddress: clientAddressOf(event), rateKey: rateKeyOf(event) });
  } catch (_) { /* not a request object */ }
}

const requestInfo = (request) => REQUESTS.get(request) || { principal: null, clientAddress: '', rateKey: '?' };
const principalOf = (request) => requestInfo(request).principal;
const requestAddress = (request) => requestInfo(request).clientAddress;
const requestRateKey = (request) => requestInfo(request).rateKey;
// The owner, as for device tokens (canManageCredentials): the signed-in user, or with auth off a
// loopback caller.
const isOwner = (request) => canManageCredentials({ mode: authMode(), principal: principalOf(request), clientAddress: requestAddress(request) });

// ─── login rate limit ──────────────────────────────────────────────────────────────────────

// server/oneTimeCodes.js: per key, at most LOGIN_MAX_FAILURES failures per LOGIN_WINDOW_MS.
const LOGIN_LIMIT = createAttemptLimiter('hooked.auth.login', { windowMs: LOGIN_WINDOW_MS, max: LOGIN_MAX_FAILURES });

// { allowed, retryAfter (s) } for a login attempt from `ip`.
const loginAllowed = (ip) => LOGIN_LIMIT.allowed(ip);
const noteLoginFailure = (ip) => LOGIN_LIMIT.fail(ip);
const noteLoginSuccess = (ip) => LOGIN_LIMIT.succeed(ip);

// ─── accessControl feature flag ─────────────────────────────────────────────────────────────

// Authentication ships behind the accessControl feature flag: with it off, Settings → Access,
// /login and /api/auth/* are hidden and the exposure warning stays quiet, so a hooked that turns
// nothing on looks exactly as before. An auth mode other than 'off' keeps all of it on whatever
// the flag says: switching a flag off must never silently drop a protection.
function accessControlOn(settings = readSettings()) {
  return settings?.featureFlags?.accessControl === true || sanitizeAuthMode(settings?.auth) !== 'off';
}

// The paths that exist only while access control is on.
function isAccessControlPath(pathname) {
  return pathname === '/login' || pathname === '/api/auth' || pathname.startsWith('/api/auth/');
}

// ─── boot warning ──────────────────────────────────────────────────────────────────────────

// A warning line when hooked listens beyond loopback with auth off, else null. Never refuses to
// start: phones and tablets pair over HOST=0.0.0.0 today.
function exposureWarning(host, mode) {
  if (mode !== 'off' || !host || isLoopback(host)) return null;
  return `[hooked] WARNING: listening on ${host} with authentication off — anyone who can reach this port can drive your sessions. ` +
    'Turn it on in Settings → Access (auth: "login" or "tokens"), or bind HOST=127.0.0.1.';
}

export {
  AUTH_FILE, SESSION_COOKIE, TOKEN_SCOPES, USER_SCOPES,
  sanitizeAuthMode, authMode, authRequired,
  hashPassword, checkPasswordHash, hasPassword, passwordProblem, setPassword, verifyPassword,
  createSession, destroySession, sessionPrincipal, requestIsHttps, sessionCookie, clearSessionCookie, readCookie,
  createDeviceToken, listDeviceTokens, revokeDeviceToken, verifyDeviceToken, internalToken,
  registerTokenVerifier, unregisterTokenVerifier,
  rememberRequest, principalOf, requestAddress, requestRateKey, isOwner,
  authenticate, hasScope, isLoopback, canManageCredentials, canChangeAuth, rateKeyOf, inRange, guardPath, routedPath, clientAddressOf, originMatches, isExemptPath, guardDecision,
  loginAllowed, noteLoginFailure, noteLoginSuccess,
  exposureWarning, accessControlOn, isAccessControlPath,
};
